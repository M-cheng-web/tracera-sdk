#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#ifndef _LARGEFILE64_SOURCE
#define _LARGEFILE64_SOURCE
#endif

#include <jni.h>
#include <android/log.h>
#include <algorithm>
#include <cerrno>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <dlfcn.h>
#include <fcntl.h>
#include <link.h>
#include <pthread.h>
#include <sched.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#include "xcrash/xcc_errno.h"
#include "xcrash/xcc_libc_support.h"
#include "xcrash/xcc_signal.h"
#include "xcrash/xcc_unwind_clang.h"
#include "xcrash/xcc_util.h"

namespace {

constexpr uint32_t kCrashRecordVersion = 5;
constexpr size_t kMaxFrames = 64;
constexpr size_t kMaxImages = 256;
constexpr size_t kImageIdCapacity = 72;
constexpr size_t kReportIdCapacity = 64;
constexpr size_t kImageNameCapacity = 128;
constexpr size_t kChildStackSize = 32 * 1024;

// Fixed naturally aligned binary layout (0 bytes implicit padding on 32-bit and 64-bit ABIs)
struct CrashRecord {
  uint32_t version;                                   // offset 0
  int32_t signal_number;                              // offset 4
  int32_t signal_code;                                // offset 8
  uint32_t frame_count;                               // offset 12
  uint64_t fault_address;                             // offset 16
  uint64_t program_counter;                           // offset 24
  uint64_t canonical_program_counter;                 // offset 32
  uint64_t process_id;                                // offset 40
  uint64_t occurred_at_ms;                            // offset 48
  char image_id[kImageIdCapacity];                    // offset 56 (72 bytes)
  char crash_report_id[kReportIdCapacity];            // offset 128 (64 bytes)
  uint64_t frame_addresses[kMaxFrames];               // offset 192 (512 bytes)
  uint64_t frame_canonical_addresses[kMaxFrames];     // offset 704 (512 bytes)
  char frame_image_ids[kMaxFrames][kImageIdCapacity]; // offset 1216 (4608 bytes)
};
static_assert(sizeof(CrashRecord) == 5824, "unexpected crash record layout");

struct LoadedImage {
  uintptr_t start;
  uintptr_t end;
  uintptr_t load_bias;
  uint64_t size_bytes;
  char build_id[kImageIdCapacity];
  char name[kImageNameCapacity];
};

struct IsolatedDumpContext {
  int fd;
  CrashRecord* record;
};

// Lock-free atomic crash_fd ownership state machine (async-signal-safe):
//   0 = kFdIdle          (crash_fd empty, idle)
//   1 = kFdProbeStaging  (sole probe_owner_tid actively writing or truncating crash_fd)
//   2 = kFdProbeStaged   (speculative probe record staged on disk while inside oldact)
//   3 = kFdFatalOwned    (terminal: sole fatal thread owns crash_fd + isolated_dumper_stack)
//   4 = kFdAcking        (sole ack_owner_tid truncating crash_fd inside nativeAcknowledge)
constexpr int32_t kFdIdle = 0;
constexpr int32_t kFdProbeStaging = 1;
constexpr int32_t kFdProbeStaged = 2;
constexpr int32_t kFdFatalOwned = 3;
constexpr int32_t kFdAcking = 4;

int crash_fd = -1;
int handlers_installed = 0;
volatile int32_t crash_fd_state = kFdIdle;
volatile pid_t probe_owner_tid = 0;
volatile pid_t ack_owner_tid = 0;
volatile pid_t fatal_handler_tid = 0;
volatile sig_atomic_t oldact_may_recover[NSIG] = {};
struct ImageTable {
  LoadedImage images[kMaxImages];
  size_t count;
};
// The signal handler reads the active table while a refresh fills the other one.
ImageTable image_tables[2];
int active_image_table = 0;
pthread_mutex_t image_refresh_mutex = PTHREAD_MUTEX_INITIALIZER;

const ImageTable& active_images() {
  return image_tables[__atomic_load_n(&active_image_table, __ATOMIC_ACQUIRE)];
}
char frozen_crash_report_id[kReportIdCapacity] = {};
// Separate buffers so recoverable probing on one thread can NEVER clobber a concurrent fatal crash.
CrashRecord signal_record_buffer{};
CrashRecord probe_record_buffer{};
alignas(16) uint8_t isolated_dumper_stack[kChildStackSize];

// Re-fault loop detection for recoverable VM (ART/V8/Hermes) SIGSEGV/SIGBUS probing
volatile pid_t last_probe_tid = 0;
volatile int last_probe_sig = 0;
volatile uint64_t last_probe_pc = 0;
volatile uint64_t last_probe_fault_addr = 0;
volatile int last_probe_same_fault_retries = 0;

void tracera_signal_handler(int signal_number, siginfo_t* info, void* context);

constexpr uintptr_t align4(uintptr_t value) { return (value + 3u) & ~uintptr_t(3u); }

const char* current_abi() {
#if defined(__aarch64__)
  return "arm64-v8a";
#elif defined(__arm__)
  return "armeabi-v7a";
#elif defined(__x86_64__)
  return "x86_64";
#elif defined(__i386__)
  return "x86";
#elif defined(__riscv)
  return "riscv64";
#else
  return "unknown";
#endif
}

void copy_fixed(char* destination, size_t capacity, const char* source) {
  if (destination == nullptr || capacity == 0) return;
  if (source == nullptr) {
    destination[0] = '\0';
    return;
  }
  size_t index = 0;
  while (index + 1 < capacity && source[index] != '\0') {
    destination[index] = source[index];
    index++;
  }
  destination[index] = '\0';
}

const char* basename_ptr(const char* path) {
  if (path == nullptr || path[0] == '\0') return "";
  const char* slash = path;
  for (const char* cursor = path; *cursor != '\0'; cursor++) {
    if (*cursor == '/') slash = cursor + 1;
  }
  return slash;
}

bool is_app_image_path(const char* path) {
  if (path == nullptr || path[0] == '\0') return false;
  if (std::strstr(path, "/data/app/") != nullptr ||
      std::strstr(path, "/data/user/") != nullptr ||
      std::strstr(path, "/mnt/expand/") != nullptr) {
    return true;
  }
  return std::strncmp(path, "/system/", 8) != 0 &&
         std::strncmp(path, "/apex/", 6) != 0 &&
         std::strncmp(path, "/vendor/", 8) != 0;
}

// Async-signal-safe ELF Build-ID reader supporting BOTH standalone `.so` files (elf_file_base == 0)
// and uncompressed `.so` libraries mapped directly from inside Android 15+ 16KB `base.apk`
// (`useLegacyPackaging = false`, where the embedded ELF begins at a non-zero ZIP file offset).
bool read_elf_build_id_from_file(const char* path, uint64_t elf_file_base, char out_hex[kImageIdCapacity]) {
  if (path == nullptr || path[0] != '/' || out_hex == nullptr) return false;
  out_hex[0] = '\0';
  const int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;

  ElfW(Ehdr) ehdr{};
  if (pread64(fd, &ehdr, sizeof(ehdr), static_cast<off64_t>(elf_file_base)) != static_cast<ssize_t>(sizeof(ehdr)) ||
      ehdr.e_ident[0] != ELFMAG0 || ehdr.e_ident[1] != ELFMAG1 ||
      ehdr.e_ident[2] != ELFMAG2 || ehdr.e_ident[3] != ELFMAG3) {
    close(fd);
    return false;
  }

  static constexpr char hex[] = "0123456789abcdef";
  bool found = false;
  const size_t phnum = std::min<size_t>(ehdr.e_phnum, 64);
  for (size_t i = 0; i < phnum && !found; i++) {
    ElfW(Phdr) phdr{};
    const off64_t ph_off = static_cast<off64_t>(elf_file_base + ehdr.e_phoff + i * sizeof(ElfW(Phdr)));
    if (pread64(fd, &phdr, sizeof(phdr), ph_off) != static_cast<ssize_t>(sizeof(phdr))) break;
    if (phdr.p_type != PT_NOTE || phdr.p_filesz == 0 || phdr.p_filesz > 4096) continue;
    uint8_t note_buf[4096];
    const size_t note_len = static_cast<size_t>(phdr.p_filesz);
    if (pread64(fd, note_buf, note_len, static_cast<off64_t>(elf_file_base + phdr.p_offset)) != static_cast<ssize_t>(note_len)) {
      continue;
    }
    size_t cursor = 0;
    while (cursor + sizeof(ElfW(Nhdr)) <= note_len) {
      ElfW(Nhdr) note{};
      auto *note_dst = reinterpret_cast<uint8_t *>(&note);
      for (size_t k = 0; k < sizeof(note); k++) {
        note_dst[k] = note_buf[cursor + k];
      }
      cursor += sizeof(ElfW(Nhdr));
      const size_t name_off = cursor;
      cursor += align4(note.n_namesz);
      const size_t desc_off = cursor;
      cursor += align4(note.n_descsz);
      if (cursor > note_len) break;
      if (note.n_type == NT_GNU_BUILD_ID && note.n_namesz >= 3 &&
          note_buf[name_off] == 'G' && note_buf[name_off + 1] == 'N' && note_buf[name_off + 2] == 'U') {
        const size_t desc_len = std::min<size_t>(note.n_descsz, 32);
        for (size_t b = 0; b < desc_len; b++) {
          out_hex[b * 2] = hex[(note_buf[desc_off + b] >> 4) & 0x0f];
          out_hex[b * 2 + 1] = hex[note_buf[desc_off + b] & 0x0f];
        }
        out_hex[desc_len * 2] = '\0';
        found = desc_len > 0;
        break;
      }
    }
  }
  close(fd);
  return found;
}

// Virtual address that the ELF file assigns to `rel_offset = map_file_offset - elf_file_base`
// in its executable segment. Linkers may place that segment at an address different from its file
// offset, so "mapping start - mapping offset" is not the load bias.
bool read_elf_executable_vaddr(
    const char* path,
    uint64_t elf_file_base,
    uint64_t map_file_offset,
    uint64_t* out_vaddr) {
  if (path == nullptr || path[0] != '/' || out_vaddr == nullptr || map_file_offset < elf_file_base) {
    return false;
  }
  const uint64_t rel_offset = map_file_offset - elf_file_base;
  const int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  bool found = false;
  ElfW(Ehdr) ehdr{};
  if (pread64(fd, &ehdr, sizeof(ehdr), static_cast<off64_t>(elf_file_base)) == static_cast<ssize_t>(sizeof(ehdr)) &&
      ehdr.e_ident[0] == ELFMAG0 && ehdr.e_ident[1] == ELFMAG1 &&
      ehdr.e_ident[2] == ELFMAG2 && ehdr.e_ident[3] == ELFMAG3) {
    const size_t phnum = std::min<size_t>(ehdr.e_phnum, 64);
    for (size_t i = 0; i < phnum; i++) {
      ElfW(Phdr) phdr{};
      const off64_t ph_off = static_cast<off64_t>(elf_file_base + ehdr.e_phoff + i * sizeof(ElfW(Phdr)));
      if (pread64(fd, &phdr, sizeof(phdr), ph_off) != static_cast<ssize_t>(sizeof(phdr))) break;
      if (phdr.p_type != PT_LOAD || (phdr.p_flags & PF_X) == 0) continue;
      const uint64_t segment_offset = static_cast<uint64_t>(phdr.p_offset);
      // The mapping starts at the page boundary at or below the segment's own offset.
      if (rel_offset + 65536 <= segment_offset ||
          rel_offset >= segment_offset + static_cast<uint64_t>(phdr.p_filesz)) {
        continue;
      }
      *out_vaddr = static_cast<uint64_t>(phdr.p_vaddr) - segment_offset + rel_offset;
      found = true;
      break;
    }
  }
  close(fd);
  return found;
}

bool parse_hex_u64(const char*& p, uint64_t& out) {
  uint64_t val = 0;
  bool any = false;
  while (*p != '\0') {
    const char c = *p;
    uint64_t digit = 0;
    if (c >= '0' && c <= '9') digit = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') digit = static_cast<uint64_t>(10 + c - 'a');
    else if (c >= 'A' && c <= 'F') digit = static_cast<uint64_t>(10 + c - 'A');
    else break;
    val = (val << 4) | digit;
    any = true;
    p++;
  }
  out = val;
  return any;
}

// Async-signal-safe /proc/self/maps fallback for dynamically loaded .so missed during init.
// Uses pure syscalls (open/read/pread/close) — NEVER calls dl_iterate_phdr / g_dl_mutex.
void resolve_missing_frames_from_proc_maps(CrashRecord* record) {
  if (record == nullptr) return;
  bool any_missing = (record->program_counter != 0 && record->image_id[0] == '\0');
  for (uint32_t i = 0; i < record->frame_count && i < kMaxFrames && !any_missing; i++) {
    if (record->frame_addresses[i] != 0 && record->frame_image_ids[i][0] == '\0') {
      any_missing = true;
    }
  }
  if (!any_missing) return;

  const int fd = open("/proc/self/maps", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return;

  char read_buf[2048];
  char line[512];
  size_t line_len = 0;

  // Fixed-size ring of immediately preceding file mappings so uncompressed `.so` files
  // mmap'd from inside Android 15+ `base.apk` (`r--p` ELF header followed by `r-xp` code)
  // can locate their embedded ELF base file offset with zero heap allocation.
  struct RecentFileMap {
    uint64_t offset;
    char path[256];
    bool valid;
  };
  RecentFileMap recent_maps[6]{};
  size_t recent_cursor = 0;

  auto process_line = [&](const char* text) {
    const char* p = text;
    uint64_t start = 0, end = 0, offset = 0;
    if (!parse_hex_u64(p, start) || *p != '-') return;
    p++;
    if (!parse_hex_u64(p, end) || *p != ' ') return;
    while (*p == ' ') p++;
    while (*p != '\0' && *p != ' ') p++; // perms
    while (*p == ' ') p++;
    if (!parse_hex_u64(p, offset)) return;
    // Skip dev + inode
    for (int col = 0; col < 2; col++) {
      while (*p == ' ') p++;
      while (*p != '\0' && *p != ' ') p++;
    }
    while (*p == ' ') p++;
    if (*p != '/') return;

    bool hits_any = (record->program_counter >= start && record->program_counter < end && record->image_id[0] == '\0');
    for (uint32_t i = 0; i < record->frame_count && i < kMaxFrames && !hits_any; i++) {
      if (record->frame_addresses[i] >= start && record->frame_addresses[i] < end &&
          record->frame_image_ids[i][0] == '\0') {
        hits_any = true;
      }
    }

    if (hits_any) {
      char build_id[kImageIdCapacity];
      uint64_t elf_file_base = 0;
      uint64_t resolved_vaddr = offset;
      bool found_elf = false;
      if (read_elf_build_id_from_file(p, 0, build_id)) {
        elf_file_base = 0;
        resolved_vaddr = offset;
        (void)read_elf_executable_vaddr(p, 0, offset, &resolved_vaddr);
        found_elf = true;
      } else if (offset > 0) {
        // Embedded uncompressed `.so` inside Android 15+ `base.apk`: ALWAYS validate that
        // `offset - candidate_base` genuinely falls within that ELF's `PT_LOAD (PF_X)` segment
        // BEFORE accepting its GNU Build-ID so neighboring `.so` files in `base.apk` can never
        // be misattributed to this mapping.
        uint64_t candidate_vaddr = 0;
        if (read_elf_executable_vaddr(p, offset, offset, &candidate_vaddr) &&
            read_elf_build_id_from_file(p, offset, build_id)) {
          elf_file_base = offset;
          resolved_vaddr = candidate_vaddr;
          found_elf = true;
        } else {
          for (size_t back = 1; back <= 6; back++) {
            const size_t idx = (recent_cursor + 6 - back) % 6;
            const RecentFileMap& prev = recent_maps[idx];
            if (!prev.valid || prev.offset > offset) continue;
            if (std::strcmp(prev.path, p) != 0) continue;
            if (read_elf_executable_vaddr(p, prev.offset, offset, &candidate_vaddr) &&
                read_elf_build_id_from_file(p, prev.offset, build_id)) {
              elf_file_base = prev.offset;
              resolved_vaddr = candidate_vaddr;
              found_elf = true;
              break;
            }
          }
        }
      }
      if (found_elf) {
        const uint64_t vaddr = resolved_vaddr;
        const uint64_t base = start >= vaddr ? (start - vaddr) : start;
        if (record->program_counter >= start && record->program_counter < end && record->image_id[0] == '\0') {
          record->canonical_program_counter = record->program_counter - base;
          copy_fixed(record->image_id, sizeof(record->image_id), build_id);
        }
        for (uint32_t i = 0; i < record->frame_count && i < kMaxFrames; i++) {
          if (record->frame_addresses[i] >= start && record->frame_addresses[i] < end &&
              record->frame_image_ids[i][0] == '\0') {
            record->frame_canonical_addresses[i] = record->frame_addresses[i] - base;
            copy_fixed(record->frame_image_ids[i], kImageIdCapacity, build_id);
          }
        }
      }
    }

    RecentFileMap& slot = recent_maps[recent_cursor];
    slot.offset = offset;
    copy_fixed(slot.path, sizeof(slot.path), p);
    slot.valid = true;
    recent_cursor = (recent_cursor + 1) % 6;
  };

  while (true) {
    const ssize_t n = read(fd, read_buf, sizeof(read_buf));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    for (ssize_t i = 0; i < n; i++) {
      const char ch = read_buf[i];
      if (ch == '\n') {
        line[line_len] = '\0';
        process_line(line);
        line_len = 0;
      } else if (line_len + 1 < sizeof(line)) {
        line[line_len++] = ch;
      }
    }
  }
  if (line_len > 0) {
    line[line_len] = '\0';
    process_line(line);
  }
  close(fd);
}

struct ImageCollectPass {
  bool app_only;
  ImageTable* table;
};

int collect_image(dl_phdr_info* info, size_t, void* data) {
  const auto* pass = reinterpret_cast<const ImageCollectPass*>(data);
  ImageTable& table = *pass->table;
  if (table.count >= kMaxImages) return 1;
  if (pass->app_only != is_app_image_path(info->dlpi_name)) return 0;

  uintptr_t start = UINTPTR_MAX;
  uintptr_t end = 0;
  const uint8_t* build_id = nullptr;
  size_t build_id_size = 0;
  for (ElfW(Half) index = 0; index < info->dlpi_phnum; index++) {
    const ElfW(Phdr)& header = info->dlpi_phdr[index];
    if (header.p_type == PT_LOAD && header.p_memsz > 0) {
      const uintptr_t segment_start = info->dlpi_addr + header.p_vaddr;
      start = std::min(start, segment_start);
      end = std::max(end, segment_start + static_cast<uintptr_t>(header.p_memsz));
    }
    if (header.p_type != PT_NOTE) continue;
    uintptr_t cursor = info->dlpi_addr + header.p_vaddr;
    const uintptr_t limit = cursor + static_cast<uintptr_t>(header.p_memsz);
    while (cursor + sizeof(ElfW(Nhdr)) <= limit) {
      const auto* note = reinterpret_cast<const ElfW(Nhdr)*>(cursor);
      cursor += sizeof(ElfW(Nhdr));
      const auto* name = reinterpret_cast<const char*>(cursor);
      cursor += align4(note->n_namesz);
      const auto* description = reinterpret_cast<const uint8_t*>(cursor);
      cursor += align4(note->n_descsz);
      if (cursor > limit) break;
      if (note->n_type == NT_GNU_BUILD_ID && note->n_namesz >= 3 &&
          name[0] == 'G' && name[1] == 'N' && name[2] == 'U') {
        build_id = description;
        build_id_size = std::min<size_t>(note->n_descsz, 32);
      }
    }
  }
  if (start == UINTPTR_MAX || end <= start || build_id == nullptr || build_id_size == 0) return 0;
  LoadedImage& image = table.images[table.count++];
  image.start = start;
  image.end = end;
  image.load_bias = info->dlpi_addr;
  image.size_bytes = static_cast<uint64_t>(end - start);
  static constexpr char hex[] = "0123456789abcdef";
  for (size_t index = 0; index < build_id_size; index++) {
    image.build_id[index * 2] = hex[(build_id[index] >> 4) & 0x0f];
    image.build_id[index * 2 + 1] = hex[build_id[index] & 0x0f];
  }
  image.build_id[build_id_size * 2] = '\0';
  copy_fixed(image.name, sizeof(image.name), basename_ptr(info->dlpi_name));
  return 0;
}

bool same_images(const ImageTable& left, const ImageTable& right) {
  if (left.count != right.count) return false;
  for (size_t index = 0; index < left.count; index++) {
    if (left.images[index].start != right.images[index].start ||
        std::strcmp(left.images[index].build_id, right.images[index].build_id) != 0) {
      return false;
    }
  }
  return true;
}

// Called ONLY on normal JNI threads (never in signal handler / vfork dumper).
// Pass 1 collects App .so images first so /system/lib64/*.so never evict App libs.
bool refresh_images() {
  pthread_mutex_lock(&image_refresh_mutex);
  const int active = __atomic_load_n(&active_image_table, __ATOMIC_ACQUIRE);
  ImageTable& next = image_tables[1 - active];
  next.count = 0;
  ImageCollectPass app_pass{true, &next};
  dl_iterate_phdr(collect_image, &app_pass);
  ImageCollectPass sys_pass{false, &next};
  dl_iterate_phdr(collect_image, &sys_pass);
  const bool changed = !same_images(image_tables[active], next);
  if (changed) __atomic_store_n(&active_image_table, 1 - active, __ATOMIC_RELEASE);
  pthread_mutex_unlock(&image_refresh_mutex);
  return changed;
}

void prepare_images() {
  if (active_images().count == 0) (void)refresh_images();
}

const LoadedImage* image_for(uintptr_t address) {
  const ImageTable& table = active_images();
  for (size_t index = 0; index < table.count; index++) {
    if (address >= table.images[index].start && address < table.images[index].end) {
      return &table.images[index];
    }
  }
  return nullptr;
}

bool is_debuggerd_or_default_handler(const struct sigaction& oldact,
                                     const struct sigaction* sigabrt_oldact) {
  if ((oldact.sa_flags & SA_SIGINFO) == 0) {
    return oldact.sa_handler == SIG_DFL || oldact.sa_handler == SIG_IGN ||
           oldact.sa_handler == nullptr;
  }
  if (oldact.sa_sigaction == nullptr) return true;

  // Any handler installed identically on both SIGABRT and SIGSEGV/SIGBUS is a
  // fatal crash reporter (such as Android debuggerd_signal_handler or Crashpad),
  // never a recoverable VM guard-page fault handler.
  if (sigabrt_oldact != nullptr &&
      (sigabrt_oldact->sa_flags & SA_SIGINFO) != 0 &&
      sigabrt_oldact->sa_sigaction == oldact.sa_sigaction) {
    return true;
  }

  Dl_info info{};
  // On Android 15+, debuggerd_signal_handler may not resolve via dladdr.
  // Never assume an unresolvable handler is a recoverable VM handler.
  if (dladdr(reinterpret_cast<const void*>(oldact.sa_sigaction), &info) == 0) {
    return true;
  }
  if (info.dli_sname != nullptr && std::strstr(info.dli_sname, "debuggerd") != nullptr) {
    return true;
  }
  if (info.dli_fname == nullptr) {
    return true;
  }
  if (std::strstr(info.dli_fname, "libdebuggerd") != nullptr ||
      std::strstr(info.dli_fname, "tombstoned") != nullptr ||
      std::strstr(info.dli_fname, "libsigchain") != nullptr ||
      std::strstr(info.dli_fname, "app_process") != nullptr ||
      std::strstr(info.dli_fname, "/system/bin/") != nullptr ||
      std::strstr(info.dli_fname, "/libc.so") != nullptr) {
    return true;
  }
  return false;
}

void classify_previous_vm_handlers() {
  for (int sig = 0; sig < NSIG; sig++) {
    oldact_may_recover[sig] = 0;
  }
  struct sigaction sigabrt_oldact{};
  const bool has_sigabrt = (xcc_signal_crash_get_oldact(SIGABRT, &sigabrt_oldact) == 0);
  static constexpr int recoverable_candidates[] = {SIGSEGV, SIGBUS};
  for (const int sig : recoverable_candidates) {
    struct sigaction oldact{};
    if (xcc_signal_crash_get_oldact(sig, &oldact) == 0 &&
        (oldact.sa_flags & SA_SIGINFO) != 0 &&
        oldact.sa_sigaction != nullptr &&
        !is_debuggerd_or_default_handler(oldact, has_sigabrt ? &sigabrt_oldact : nullptr)) {
      oldact_may_recover[sig] = 1;
    }
  }
}

void reset_probe_state() {
  last_probe_tid = 0;
  last_probe_sig = 0;
  last_probe_pc = 0;
  last_probe_fault_addr = 0;
  last_probe_same_fault_retries = 0;
}

void uninstall_handlers() {
  if (__atomic_load_n(&crash_fd_state, __ATOMIC_ACQUIRE) == kFdFatalOwned) {
    // Process is actively dumping a fatal crash: leave crash_fd, state, altstack,
    // and fatal_handler_tid completely untouched.
    return;
  }
  if (handlers_installed != 0) {
    (void)xcc_signal_crash_unregister();
  }
  for (int sig = 0; sig < NSIG; sig++) {
    oldact_may_recover[sig] = 0;
  }

  // Synchronize with any concurrent in-flight probe/ack before closing crash_fd or
  // restoring the signal altstack. Never override terminal kFdFatalOwned.
  struct timespec slice{};
  slice.tv_sec = 0;
  slice.tv_nsec = 1000000L;  // 1 ms
  bool claimed_for_teardown = false;
  for (int attempt = 0; attempt < 250; attempt++) {
    int32_t state = __atomic_load_n(&crash_fd_state, __ATOMIC_ACQUIRE);
    if (state == kFdFatalOwned) {
      return;
    }
    if (state == kFdProbeStaging || state == kFdAcking) {
      (void)nanosleep(&slice, nullptr);
      continue;
    }
    if (__atomic_compare_exchange_n(
            &crash_fd_state, &state, kFdAcking, false,
            __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
      claimed_for_teardown = true;
      break;
    }
  }
  if (!claimed_for_teardown) {
    return;
  }

  __atomic_store_n(&ack_owner_tid, gettid(), __ATOMIC_RELEASE);
  if (handlers_installed != 0) {
    xcc_signal_crash_restore_altstack();
    handlers_installed = 0;
  }
  if (crash_fd >= 0) {
    close(crash_fd);
    crash_fd = -1;
  }
  reset_probe_state();
  __atomic_store_n(&ack_owner_tid, 0, __ATOMIC_RELEASE);
  int32_t expected_acking = kFdAcking;
  (void)__atomic_compare_exchange_n(
      &crash_fd_state, &expected_acking, kFdIdle, false,
      __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

uint64_t program_counter(void* context) {
  if (context == nullptr) return 0;
  auto* state = reinterpret_cast<ucontext_t*>(context);
#if defined(__aarch64__)
  return static_cast<uint64_t>(state->uc_mcontext.pc);
#elif defined(__arm__)
  return static_cast<uint64_t>(state->uc_mcontext.arm_pc);
#elif defined(__x86_64__)
  return static_cast<uint64_t>(state->uc_mcontext.gregs[REG_RIP]);
#elif defined(__i386__)
  return static_cast<uint64_t>(state->uc_mcontext.gregs[REG_EIP]);
#elif defined(__riscv)
  return static_cast<uint64_t>(state->uc_mcontext.__gregs[REG_PC]);
#else
  return 0;
#endif
}

uint64_t current_time_ms() {
  struct timespec value{};
  if (clock_gettime(CLOCK_REALTIME, &value) != 0) return 0;
  return static_cast<uint64_t>(value.tv_sec) * 1000u + static_cast<uint64_t>(value.tv_nsec) / 1000000u;
}

void record_frame(CrashRecord& record, size_t slot, uint64_t address) {
  record.frame_addresses[slot] = address;
  record.frame_canonical_addresses[slot] = address;
  record.frame_image_ids[slot][0] = '\0';
  if (const LoadedImage* image = image_for(static_cast<uintptr_t>(address))) {
    record.frame_canonical_addresses[slot] = address - static_cast<uint64_t>(image->load_bias);
    copy_fixed(record.frame_image_ids[slot], kImageIdCapacity, image->build_id);
  }
}

// Everything that can be recorded without touching the crashed thread's stack.
void populate_crash_facts(CrashRecord& record, int signal_number, siginfo_t* info, void* context) {
  xcc_libc_support_memset(&record, 0, sizeof(record));
  record.version = kCrashRecordVersion;
  record.signal_number = signal_number;
  record.signal_code = info == nullptr ? 0 : info->si_code;
  record.fault_address = (info != nullptr && xcc_util_signal_has_si_addr(info))
                             ? static_cast<uint64_t>(reinterpret_cast<uintptr_t>(info->si_addr))
                             : 0;
  record.program_counter = program_counter(context);
  record.canonical_program_counter = record.program_counter;
  if (const LoadedImage* image = image_for(static_cast<uintptr_t>(record.program_counter))) {
    record.canonical_program_counter = record.program_counter - static_cast<uint64_t>(image->load_bias);
    copy_fixed(record.image_id, sizeof(record.image_id), image->build_id);
  }
  copy_fixed(record.crash_report_id, sizeof(record.crash_report_id), frozen_crash_report_id);
  record.process_id = static_cast<uint64_t>(getpid());
  record.occurred_at_ms = current_time_ms();

  if (record.program_counter != 0) {
    record_frame(record, 0, record.program_counter);
    record.frame_count = 1;
  }
}

// Walks a stack that may be corrupt, so it can fault itself.
void populate_crash_frames(CrashRecord& record, void* context) {
  size_t frame_count = record.frame_count;
  uintptr_t unwound[kMaxFrames];
  const size_t unwound_count = xcc_unwind_clang_capture_pcs(
      reinterpret_cast<ucontext_t*>(context), unwound, kMaxFrames);
  for (size_t index = 0; index < unwound_count && frame_count < kMaxFrames; index++) {
    const uint64_t addr = static_cast<uint64_t>(unwound[index]);
    if (addr == 0 || (frame_count > 0 && addr == record.frame_addresses[frame_count - 1])) continue;
    record_frame(record, frame_count++, addr);
  }
  record.frame_count = static_cast<uint32_t>(frame_count);
}

int persist_record_to_fd(int fd, const CrashRecord* record, bool sync = true) {
  if (fd < 0 || record == nullptr) return -1;
  if (lseek(fd, 0, SEEK_SET) < 0) return -1;
  if (xcc_util_write(fd, reinterpret_cast<const char*>(record), sizeof(*record)) != 0) return -1;
  if (ftruncate(fd, static_cast<off_t>(sizeof(*record))) != 0) return -1;
  if (sync) (void)fsync(fd);
  return 0;
}

// xCrash-style isolated child dumper: executes crash record persistence in an isolated child
// process (CLONE_VFORK | CLONE_FS | CLONE_UNTRACED on arm/arm64/x86_64; fork on x86) guarded by
// alarm(5), falling back to direct async-signal-safe write if clone/fork is disallowed.
int isolated_dumper_entry(void* arg) {
  alarm(5);
  auto* dump = reinterpret_cast<IsolatedDumpContext*>(arg);
  resolve_missing_frames_from_proc_maps(dump->record);
  const int rc = persist_record_to_fd(dump->fd, dump->record);
  _exit(rc == 0 ? 0 : 1);
}

void write_record_via_isolated_dumper(int fd, CrashRecord* record) {
  if (fd < 0 || record == nullptr) return;
  IsolatedDumpContext dump{fd, record};
  int child_ok = 0;
#ifndef __i386__
  void* stack_top = isolated_dumper_stack + kChildStackSize;
  const pid_t child = clone(
      isolated_dumper_entry,
      stack_top,
      CLONE_VFORK | CLONE_FS | CLONE_UNTRACED,
      &dump);
  if (child > 0) {
    int status = 0;
    const pid_t waited = XCC_UTIL_TEMP_FAILURE_RETRY(waitpid(child, &status, __WALL));
    if (waited == child && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
      child_ok = 1;
    }
  }
#else
  const pid_t child = fork();
  if (child == 0) {
    isolated_dumper_entry(&dump);
  } else if (child > 0) {
    int status = 0;
    const pid_t waited = XCC_UTIL_TEMP_FAILURE_RETRY(waitpid(child, &status, __WALL));
    if (waited == child && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
      child_ok = 1;
    }
  }
#endif
  if (!child_ok) {
    resolve_missing_frames_from_proc_maps(record);
    (void)persist_record_to_fd(fd, record);
  }
}

uintptr_t query_kernel_signal_handler(int signal_number) {
  // Query the kernel signal disposition directly via SYS_rt_sigaction so Android's libsigchain
  // user-handler cache cannot mask debuggerd resetting the real kernel handler to SIG_DFL.
  struct KernelRtSigaction {
    uintptr_t handler;
    unsigned long flags;
    uintptr_t restorer;
    uint64_t mask;
    uint64_t pad[4];
  };
  KernelRtSigaction kact{};
  if (syscall(SYS_rt_sigaction, signal_number, nullptr, &kact, static_cast<size_t>(8)) != 0) {
    return static_cast<uintptr_t>(-1);
  }
  return kact.handler;
}

// Atomically claim terminal exclusive ownership of crash_fd and isolated_dumper_stack.
// Returns true for AT MOST ONE fatal thread in the entire process lifetime; waits up to
// ~250ms (using async-signal-safe nanosleep) if another thread is mid-fsync in kFdProbeStaging
// or kFdAcking, and breaks immediately on genuine same-thread self-reentry.
bool claim_fatal_fd_ownership(pid_t self_tid) {
  if (crash_fd < 0) return false;
  struct timespec slice{};
  slice.tv_sec = 0;
  slice.tv_nsec = 1000000L;  // 1 ms
  for (int attempt = 0; attempt < 250; attempt++) {
    int32_t state = __atomic_load_n(&crash_fd_state, __ATOMIC_ACQUIRE);
    if (state == kFdFatalOwned) return false;
    if (state == kFdProbeStaging) {
      if (__atomic_load_n(&probe_owner_tid, __ATOMIC_ACQUIRE) == self_tid) {
        if (__atomic_compare_exchange_n(
                &crash_fd_state, &state, kFdFatalOwned, false,
                __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
          return true;
        }
        continue;
      }
      (void)nanosleep(&slice, nullptr);
      continue;
    }
    if (state == kFdAcking) {
      if (__atomic_load_n(&ack_owner_tid, __ATOMIC_ACQUIRE) == self_tid) {
        if (__atomic_compare_exchange_n(
                &crash_fd_state, &state, kFdFatalOwned, false,
                __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
          return true;
        }
        continue;
      }
      (void)nanosleep(&slice, nullptr);
      continue;
    }
    if (__atomic_compare_exchange_n(
            &crash_fd_state, &state, kFdFatalOwned, false,
            __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
      return true;
    }
  }
  return false;
}

void tracera_signal_handler(int signal_number, siginfo_t* info, void* context) {
  const pid_t tid = gettid();

  // Guard against recursive re-entry on THIS SAME thread while inside our fatal dumper path
  if (__atomic_load_n(&fatal_handler_tid, __ATOMIC_ACQUIRE) == tid) {
    (void)xcc_signal_crash_unregister();
    if (info != nullptr) {
      (void)xcc_signal_crash_queue(info);
    }
    return;
  }

  const uint64_t pc_before = program_counter(context);
  const uint64_t fault_addr = (info != nullptr && xcc_util_signal_has_si_addr(info))
                                  ? static_cast<uint64_t>(reinterpret_cast<uintptr_t>(info->si_addr))
                                  : 0;

  // Check for ART/V8/Hermes recoverable SIGSEGV/SIGBUS handler installed before Tracera.
  // If THIS same thread already owns probe_owner_tid, oldact itself faulted recursively -> fatal path.
  const bool is_recoverable_candidate =
      signal_number >= 0 && signal_number < NSIG &&
      (signal_number == SIGSEGV || signal_number == SIGBUS) &&
      oldact_may_recover[signal_number] != 0 &&
      info != nullptr && !SI_FROMUSER(info) &&
      __atomic_load_n(&probe_owner_tid, __ATOMIC_ACQUIRE) != tid;

  const bool is_repeated_unrecovered_fault =
      (last_probe_tid == tid &&
       last_probe_sig == signal_number &&
       last_probe_pc == pc_before &&
       last_probe_fault_addr == fault_addr &&
       last_probe_same_fault_retries > 0);

  if (is_recoverable_candidate && !is_repeated_unrecovered_fault) {
    struct sigaction oldact{};
    if (xcc_signal_crash_get_oldact(signal_number, &oldact) == 0 &&
        (oldact.sa_flags & SA_SIGINFO) != 0 &&
        oldact.sa_sigaction != nullptr) {
      pid_t expected_probe = 0;
      const bool owns_probe = __atomic_compare_exchange_n(
          &probe_owner_tid, &expected_probe, tid, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);

      const uintptr_t kernel_handler_before = query_kernel_signal_handler(signal_number);
      bool staged_on_fd = false;

      if (owns_probe) {
        // Speculatively stage into dedicated probe_record_buffer ONLY if crash_fd is idle.
        // Never touches signal_record_buffer and never overwrites a kFdFatalOwned crash.
        int32_t expected_fd = kFdIdle;
        if (crash_fd >= 0 &&
            __atomic_compare_exchange_n(
                &crash_fd_state, &expected_fd, kFdProbeStaging, false,
                __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
          populate_crash_facts(probe_record_buffer, signal_number, info, context);
          (void)persist_record_to_fd(crash_fd, &probe_record_buffer, false);
          populate_crash_frames(probe_record_buffer, context);
          (void)persist_record_to_fd(crash_fd, &probe_record_buffer);
          staged_on_fd = true;
          int32_t staging = kFdProbeStaging;
          (void)__atomic_compare_exchange_n(
              &crash_fd_state, &staging, kFdProbeStaged, false,
              __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
        }
        last_probe_tid = tid;
        last_probe_sig = signal_number;
        last_probe_pc = pc_before;
        last_probe_fault_addr = fault_addr;
      }

      oldact.sa_sigaction(signal_number, info, context);

      // Inspect BOTH userspace sigaction (libsigchain) AND raw kernel rt_sigaction:
      // Android debuggerd resets the real kernel handler to SIG_DFL via raw syscall
      // (bypassing libsigchain) before returning to trigger fatal death.
      struct sigaction current{};
      const bool handler_still_ours =
          (sigaction(signal_number, nullptr, &current) == 0 &&
           (current.sa_flags & SA_SIGINFO) != 0 &&
           current.sa_sigaction == tracera_signal_handler);
      const uintptr_t kernel_handler_after = query_kernel_signal_handler(signal_number);
      const bool kernel_handler_reset =
          kernel_handler_after == reinterpret_cast<uintptr_t>(SIG_DFL) ||
          kernel_handler_after == reinterpret_cast<uintptr_t>(SIG_IGN) ||
          (kernel_handler_before != static_cast<uintptr_t>(-1) &&
           kernel_handler_after != static_cast<uintptr_t>(-1) &&
           kernel_handler_after != kernel_handler_before);

      if (!owns_probe) {
        // Concurrent recoverable candidate on another thread while Thread 1 held probe_owner_tid:
        // if VM recovered, return cleanly without touching shared probe/fd state; if fatal, fall through.
        if (handler_still_ours && !kernel_handler_reset) {
          return;
        }
      } else if (!handler_still_ours || kernel_handler_reset) {
        // Previous handler (or debuggerd via raw rt_sigaction) uninstalled handler for fatal death:
        // atomically claim terminal kFdFatalOwned before touching isolated_dumper_stack / crash_fd.
        if (claim_fatal_fd_ownership(tid)) {
          __atomic_store_n(&fatal_handler_tid, tid, __ATOMIC_RELEASE);
          if (!staged_on_fd) {
            populate_crash_facts(probe_record_buffer, signal_number, info, context);
            populate_crash_frames(probe_record_buffer, context);
          }
          write_record_via_isolated_dumper(crash_fd, &probe_record_buffer);
          __atomic_store_n(&fatal_handler_tid, 0, __ATOMIC_RELEASE);
        }
        reset_probe_state();
        __atomic_store_n(&probe_owner_tid, 0, __ATOMIC_RELEASE);
        return;
      } else {
        // Previous VM handler recovered (PC rewritten to landing pad or mprotect guard recovery):
        // ONLY truncate crash_fd if crash_fd_state is STILL kFdProbeStaged (never wipe kFdFatalOwned!).
        if (staged_on_fd) {
          int32_t expected_staged = kFdProbeStaged;
          if (__atomic_compare_exchange_n(
                  &crash_fd_state, &expected_staged, kFdProbeStaging, false,
                  __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            if (crash_fd >= 0) {
              (void)ftruncate(crash_fd, 0);
              (void)fsync(crash_fd);
            }
            int32_t expected_staging = kFdProbeStaging;
            (void)__atomic_compare_exchange_n(
                &crash_fd_state, &expected_staging, kFdIdle, false,
                __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
          }
        }
        const uint64_t pc_after = program_counter(context);
        if (pc_after != pc_before) {
          reset_probe_state();
        } else {
          last_probe_same_fault_retries = 1;
        }
        __atomic_store_n(&probe_owner_tid, 0, __ATOMIC_RELEASE);
        return;
      }
    }
  }

  // Fatal signal path: terminal kFdFatalOwned guarantees exclusive ownership of
  // signal_record_buffer, crash_fd, and isolated_dumper_stack across all threads.
  if (claim_fatal_fd_ownership(tid)) {
    __atomic_store_n(&fatal_handler_tid, tid, __ATOMIC_RELEASE);
    // All signals are blocked here: if unwinding a damaged stack faults, the kernel ends the
    // process at once, so the facts must already be on disk.
    populate_crash_facts(signal_record_buffer, signal_number, info, context);
    (void)persist_record_to_fd(crash_fd, &signal_record_buffer);
    populate_crash_frames(signal_record_buffer, context);
    write_record_via_isolated_dumper(crash_fd, &signal_record_buffer);
    __atomic_store_n(&fatal_handler_tid, 0, __ATOMIC_RELEASE);
  }

  // Restore original signal handlers (debuggerd / SIG_DFL) so Android Tombstone runs cleanly.
  (void)xcc_signal_crash_unregister();

  // Preserve exact crashing-thread attribution in Android Tombstone:
  // - For SIGABRT or SI_FROMUSER(info), xcc_signal_crash_queue uses
  //   syscall(SYS_rt_tgsigqueueinfo, getpid(), gettid(), sig, info) targeting THIS exact thread.
  // - For kernel hardware faults (SIGSEGV/SIGBUS/SIGILL/SIGFPE/SIGTRAP/SIGSYS), returning from the
  //   signal handler re-executes the faulting instruction on THIS exact thread directly into
  //   Android debuggerd. NEVER call kill(getpid(), sig).
  if (info != nullptr) {
    (void)xcc_signal_crash_queue(info);
  }
}

}  // namespace

extern "C" __attribute__((used, noinline, visibility("default"))) int
tracera_known_android_native_crash_fixture(int value) {
  return value + 42;
}

extern "C" JNIEXPORT jint JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeInstall(JNIEnv* env, jclass, jstring path) {
  if (crash_fd >= 0) return EALREADY;
  int32_t expected_idle = kFdIdle;
  if (!__atomic_compare_exchange_n(
          &crash_fd_state, &expected_idle, kFdAcking, false,
          __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
    return EBUSY;
  }
  __atomic_store_n(&ack_owner_tid, gettid(), __ATOMIC_RELEASE);
  reset_probe_state();
  prepare_images();
  const char* bytes = env->GetStringUTFChars(path, nullptr);
  crash_fd = open(bytes, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR);
  env->ReleaseStringUTFChars(path, bytes);
  if (crash_fd < 0) {
    const int err = errno;
    __atomic_store_n(&ack_owner_tid, 0, __ATOMIC_RELEASE);
    int32_t expected_acking = kFdAcking;
    (void)__atomic_compare_exchange_n(
        &crash_fd_state, &expected_acking, kFdIdle, false,
        __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
    return err;
  }

  const int rc = xcc_signal_crash_register(tracera_signal_handler);
  if (rc != 0) {
    close(crash_fd);
    crash_fd = -1;
    __atomic_store_n(&ack_owner_tid, 0, __ATOMIC_RELEASE);
    int32_t expected_acking = kFdAcking;
    (void)__atomic_compare_exchange_n(
        &crash_fd_state, &expected_acking, kFdIdle, false,
        __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
    return rc;
  }
  handlers_installed = 1;
  classify_previous_vm_handlers();
  __atomic_store_n(&ack_owner_tid, 0, __ATOMIC_RELEASE);
  int32_t expected_acking = kFdAcking;
  (void)__atomic_compare_exchange_n(
      &crash_fd_state, &expected_acking, kFdIdle, false,
      __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
  return 0;
}

extern "C" JNIEXPORT void JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeSetCrashReportId(JNIEnv* env, jclass, jstring report_id) {
  if (report_id == nullptr) {
    frozen_crash_report_id[0] = '\0';
    return;
  }
  const char* bytes = env->GetStringUTFChars(report_id, nullptr);
  copy_fixed(frozen_crash_report_id, sizeof(frozen_crash_report_id), bytes);
  env->ReleaseStringUTFChars(report_id, bytes);
}

extern "C" JNIEXPORT void JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeAcknowledge(JNIEnv*, jclass) {
  if (crash_fd < 0) return;
  int32_t expected = kFdIdle;
  if (!__atomic_compare_exchange_n(
          &crash_fd_state, &expected, kFdAcking, false,
          __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
    // Never touch crash_fd or override terminal kFdFatalOwned / active probe staging.
    return;
  }
  __atomic_store_n(&ack_owner_tid, gettid(), __ATOMIC_RELEASE);
  (void)ftruncate(crash_fd, 0);
  (void)fsync(crash_fd);
  __atomic_store_n(&ack_owner_tid, 0, __ATOMIC_RELEASE);
  int32_t expected_acking = kFdAcking;
  (void)__atomic_compare_exchange_n(
      &crash_fd_state, &expected_acking, kFdIdle, false,
      __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

extern "C" JNIEXPORT void JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeUninstall(JNIEnv*, jclass) {
  uninstall_handlers();
}

extern "C" JNIEXPORT jboolean JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeRefreshImages(JNIEnv*, jclass) {
  return refresh_images() ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jobjectArray JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeImageIds(JNIEnv* env, jclass) {
  prepare_images();
  jclass string_class = env->FindClass("java/lang/String");
  const ImageTable& table = active_images();
  const size_t count = std::min<size_t>(table.count, 64);
  jobjectArray result = env->NewObjectArray(static_cast<jsize>(count), string_class, nullptr);
  for (size_t index = 0; index < count; index++) {
    jstring value = env->NewStringUTF(table.images[index].build_id);
    env->SetObjectArrayElement(result, static_cast<jsize>(index), value);
    env->DeleteLocalRef(value);
  }
  return result;
}

extern "C" JNIEXPORT jobjectArray JNICALL
Java_io_tracera_sdk_NativeCrashIntegration_nativeBinaryImages(JNIEnv* env, jclass) {
  prepare_images();
  jclass string_class = env->FindClass("java/lang/String");
  const ImageTable& table = active_images();
  const size_t count = table.count;
  jobjectArray result = env->NewObjectArray(static_cast<jsize>(count), string_class, nullptr);
  const char* abi = current_abi();
  char line[320];
  for (size_t index = 0; index < count; index++) {
    const LoadedImage& img = table.images[index];
    std::snprintf(
        line,
        sizeof(line),
        "%s|%s|%s|0x%llx|%llu",
        img.build_id,
        abi,
        img.name,
        static_cast<unsigned long long>(img.load_bias != 0 ? img.load_bias : img.start),
        static_cast<unsigned long long>(img.size_bytes));
    jstring value = env->NewStringUTF(line);
    env->SetObjectArrayElement(result, static_cast<jsize>(index), value);
    env->DeleteLocalRef(value);
  }
  return result;
}
