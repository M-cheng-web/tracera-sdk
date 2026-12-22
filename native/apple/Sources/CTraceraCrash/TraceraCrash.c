#include "TraceraCrash.h"
#include "TraceraCrashInternal.h"

#include "KSBinaryImageCache.h"
#include "KSCPU.h"
#include "KSCrashMonitor.h"
#include "KSCrashMonitorContext.h"
#include "KSCrashMonitor_MachException.h"
#include "KSCrashMonitor_NSException.h"
#include "KSCrashMonitor_Signal.h"
#include "KSDebug.h"
#include "KSDynamicLinker.h"
#include "KSMach.h"
#include "KSMachineContext.h"
#include "KSStackCursor.h"
#include "Unwind/KSStackCursor_Unwind.h"

#include <errno.h>
#include <fcntl.h>
#include <mach-o/loader.h>
#include <mach/mach.h>
#include <mach/machine.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

#define TRACERA_CRASH_RECORD_VERSION 5u

static _Atomic(int) tracera_fd = -1;
static volatile sig_atomic_t crash_recorded = 0;
static atomic_bool kscrash_callback_registered = false;
static char frozen_crash_report_id[64];
static tracera_crash_record async_safe_crash_record;

__attribute__((used, noinline, visibility("hidden")))
int tracera_known_apple_crash_fixture(int value) {
  return value + 42;
}

void tracera_crash_copy_fixed(char *destination, uint32_t capacity, const char *source) {
  if (destination == NULL || capacity == 0) return;
  uint32_t index = 0;
  if (source != NULL) {
    while (index + 1 < capacity && source[index] != '\0') {
      destination[index] = source[index];
      index++;
    }
  }
  destination[index] = '\0';
}

void tracera_crash_write_all_fd(int fd, const void *buffer, size_t length) {
  const uint8_t *cursor = (const uint8_t *)buffer;
  size_t remaining = length;
  while (remaining > 0) {
    ssize_t written = write(fd, cursor, remaining);
    if (written <= 0) {
      if (written < 0 && errno == EINTR) continue;
      break;
    }
    cursor += (size_t)written;
    remaining -= (size_t)written;
  }
}

uint64_t tracera_crash_current_time_ms(void) {
  struct timespec value;
  if (clock_gettime(CLOCK_REALTIME, &value) != 0) return 0;
  return (uint64_t)value.tv_sec * 1000u + (uint64_t)value.tv_nsec / 1000000u;
}

static const char *basename_of(const char *path) {
  if (path == NULL) return "";
  const char *last = path;
  for (const char *cursor = path; *cursor != '\0'; cursor++) {
    if (*cursor == '/') last = cursor + 1;
  }
  return last;
}

static const char *arch_for_cpu(cpu_type_t cpu_type, cpu_subtype_t cpu_subtype) {
  switch (cpu_type) {
    case CPU_TYPE_ARM64:
#ifdef CPU_SUBTYPE_ARM64E
      if ((cpu_subtype & ~CPU_SUBTYPE_MASK) == CPU_SUBTYPE_ARM64E) return "arm64e";
#endif
      return "arm64";
    case CPU_TYPE_X86_64:
      return "x86_64";
    case CPU_TYPE_ARM:
      return "arm";
    case CPU_TYPE_I386:
      return "i386";
    default:
      return "unknown";
  }
}

static void format_uuid_bytes(const uint8_t uuid_bytes[16], char destination[40]) {
  static const char hex[] = "0123456789ABCDEF";
  uint32_t output = 0;
  for (uint32_t byte = 0; byte < 16; byte++) {
    if (byte == 4 || byte == 6 || byte == 8 || byte == 10) {
      destination[output++] = '-';
    }
    destination[output++] = hex[(uuid_bytes[byte] >> 4) & 0x0f];
    destination[output++] = hex[uuid_bytes[byte] & 0x0f];
  }
  destination[output] = '\0';
}

static int extract_binary_image(const struct mach_header *header, const char *image_name,
                                tracera_binary_image *target) {
  if (header == NULL || target == NULL) return 0;
  memset(target, 0, sizeof(*target));

  const uint8_t *uuid = ksbic_getUUIDForHeader(header);
  if (uuid == NULL) return 0;
  format_uuid_bytes(uuid, target->uuid);

  intptr_t slide = ksbic_getImageSlide(header);
  const uint8_t *cursor;
  uint32_t command_count;
  if (header->magic == MH_MAGIC_64 || header->magic == MH_CIGAM_64) {
    const struct mach_header_64 *header64 = (const struct mach_header_64 *)header;
    cursor = (const uint8_t *)(header64 + 1);
    command_count = header64->ncmds;
  } else {
    cursor = (const uint8_t *)(header + 1);
    command_count = header->ncmds;
  }

  uintptr_t minimum = UINTPTR_MAX;
  uintptr_t maximum = 0;
  uint64_t text_size = 0;
  for (uint32_t index = 0; index < command_count; index++) {
    const struct load_command *command = (const struct load_command *)cursor;
    if (command->cmdsize < sizeof(struct load_command)) break;
    if (command->cmd == LC_SEGMENT_64) {
      const struct segment_command_64 *segment = (const struct segment_command_64 *)command;
      if (segment->vmsize != 0 && segment->initprot != 0) {
        uintptr_t start = (uintptr_t)((intptr_t)segment->vmaddr + slide);
        uintptr_t end = start + (uintptr_t)segment->vmsize;
        if (start < minimum) minimum = start;
        if (end > maximum) maximum = end;
        if (strcmp(segment->segname, "__TEXT") == 0) {
          text_size = segment->vmsize;
        }
      }
    } else if (command->cmd == LC_SEGMENT) {
      const struct segment_command *segment = (const struct segment_command *)command;
      if (segment->vmsize != 0 && segment->initprot != 0) {
        uintptr_t start = (uintptr_t)((intptr_t)segment->vmaddr + slide);
        uintptr_t end = start + (uintptr_t)segment->vmsize;
        if (start < minimum) minimum = start;
        if (end > maximum) maximum = end;
        if (strcmp(segment->segname, "__TEXT") == 0) {
          text_size = segment->vmsize;
        }
      }
    }
    cursor += command->cmdsize;
  }

  if (minimum == UINTPTR_MAX || maximum <= minimum) return 0;

  target->load_address = (uint64_t)(uintptr_t)header;
  target->size_bytes = text_size > 0 ? text_size : (uint64_t)(maximum - minimum);
  target->slide = (int64_t)slide;
  tracera_crash_copy_fixed(target->arch, (uint32_t)sizeof(target->arch),
                           arch_for_cpu(header->cputype, header->cpusubtype));
  tracera_crash_copy_fixed(target->name, (uint32_t)sizeof(target->name), basename_of(image_name));
  return 1;
}

int tracera_crash_normalize_address_async_safe(uint64_t address, uint64_t *canonical_address,
                                               char *image_id, uint32_t image_id_capacity) {
  if (canonical_address != NULL) *canonical_address = address;
  if (image_id != NULL && image_id_capacity > 0) image_id[0] = '\0';
  if (address == 0) return ENOENT;

  uintptr_t slide = 0;
  const struct mach_header *header = ksbic_findImageForAddress((uintptr_t)address, &slide, NULL);
  if (header == NULL) return ENOENT;

  if (canonical_address != NULL) {
    *canonical_address = (uint64_t)((uintptr_t)address - slide);
  }
  const uint8_t *uuid = ksbic_getUUIDForHeader(header);
  if (uuid != NULL && image_id != NULL && image_id_capacity >= 37) {
    char formatted[40];
    format_uuid_bytes(uuid, formatted);
    tracera_crash_copy_fixed(image_id, image_id_capacity, formatted);
  }
  return 0;
}

int tracera_crash_normalize_address(uint64_t address, uint64_t *canonical_address,
                                    char *image_id, uint32_t image_id_capacity) {
  ksdl_init();
  return tracera_crash_normalize_address_async_safe(address, canonical_address,
                                                    image_id, image_id_capacity);
}

int tracera_crash_main_image_id(char *destination, uint32_t capacity) {
  ksdl_init();
  const struct mach_header *app_header = ksbic_getAppHeader();
  if (app_header == NULL) return ENOENT;
  const uint8_t *uuid = ksbic_getUUIDForHeader(app_header);
  if (uuid == NULL) return ENOENT;
  char formatted[40];
  format_uuid_bytes(uuid, formatted);
  tracera_crash_copy_fixed(destination, capacity, formatted);
  return 0;
}

uint32_t tracera_crash_copy_binary_images(tracera_binary_image *destination, uint32_t max_count) {
  ksdl_init();
  uint32_t total = 0;
  const ks_dyld_image_info *images = ksbic_getImages(&total);
  if (images == NULL || total == 0) return 0;

  uint32_t limit = max_count;
  if (destination == NULL || limit == 0 || limit > TRACERA_CRASH_MAX_IMAGES) {
    limit = TRACERA_CRASH_MAX_IMAGES;
  }

  uint32_t copied = 0;
  for (uint32_t index = 0; index < total && copied < limit; index++) {
    tracera_binary_image item;
    if (!extract_binary_image(images[index].imageLoadAddress, images[index].imageFilePath, &item)) {
      continue;
    }
    if (destination != NULL && max_count > 0) {
      destination[copied] = item;
    }
    copied++;
  }
  return copied;
}

void tracera_crash_set_report_id(const char *crash_report_id) {
  tracera_crash_copy_fixed(frozen_crash_report_id, (uint32_t)sizeof(frozen_crash_report_id),
                           crash_report_id);
}

const char *tracera_crash_current_report_id(void) {
  return frozen_crash_report_id;
}

static void record_mach_or_signal_crash(struct KSCrash_MonitorContext *monitorContext) {
  int fd = atomic_load(&tracera_fd);
  if (fd < 0 || crash_recorded != 0 || tracera_exception_was_recorded() != 0) {
    return;
  }
  crash_recorded = 1;

  tracera_crash_record *record = &async_safe_crash_record;
  memset(record, 0, sizeof(*record));
  record->version = TRACERA_CRASH_RECORD_VERSION;

  int signum = monitorContext->signal.signum;
  if (signum == 0 && monitorContext->mach.type != 0) {
    signum = ksmach_signalForMachException(monitorContext->mach.type,
                                           (mach_exception_code_t)monitorContext->mach.code);
  }
  record->signal_number = signum;
  record->signal_code = monitorContext->signal.sigcode != 0
                            ? monitorContext->signal.sigcode
                            : (int32_t)monitorContext->mach.code;
  record->fault_address = (uint64_t)monitorContext->faultAddress;

  uint64_t pc = 0;
  if (monitorContext->offendingMachineContext != NULL) {
    pc = (uint64_t)kscpu_normaliseInstructionPointer(
        kscpu_instructionAddress(monitorContext->offendingMachineContext));
  }

  uint32_t out_frames = 0;
  KSStackCursor *cursor = (KSStackCursor *)monitorContext->stackCursor;
  if (cursor != NULL) {
    cursor->resetCursor(cursor);
    while (out_frames < TRACERA_CRASH_MAX_FRAMES && cursor->advanceCursor(cursor)) {
      uint64_t addr = (uint64_t)cursor->stackEntry.address;
      if (addr == 0) continue;
      if (out_frames > 0 && addr == record->frame_addresses[out_frames - 1]) continue;
      record->frame_addresses[out_frames] = addr;
      record->frame_canonical_addresses[out_frames] = addr;
      (void)tracera_crash_normalize_address_async_safe(
          addr, &record->frame_canonical_addresses[out_frames],
          record->frame_image_ids[out_frames], 40);
      out_frames++;
    }
  }

  if (pc == 0 && out_frames > 0) {
    pc = record->frame_addresses[0];
  } else if (pc != 0 && (out_frames == 0 || record->frame_addresses[0] != pc)) {
    uint32_t shift_count =
        out_frames < TRACERA_CRASH_MAX_FRAMES ? out_frames : (TRACERA_CRASH_MAX_FRAMES - 1);
    for (uint32_t idx = shift_count; idx > 0; idx--) {
      record->frame_addresses[idx] = record->frame_addresses[idx - 1];
      record->frame_canonical_addresses[idx] = record->frame_canonical_addresses[idx - 1];
      tracera_crash_copy_fixed(record->frame_image_ids[idx], 40,
                               record->frame_image_ids[idx - 1]);
    }
    record->frame_addresses[0] = pc;
    record->frame_canonical_addresses[0] = pc;
    (void)tracera_crash_normalize_address_async_safe(
        pc, &record->frame_canonical_addresses[0], record->frame_image_ids[0], 40);
    if (out_frames < TRACERA_CRASH_MAX_FRAMES) out_frames++;
  }

  record->program_counter = pc;
  record->canonical_program_counter = pc;
  (void)tracera_crash_normalize_address_async_safe(
      pc, &record->canonical_program_counter, record->image_id,
      (uint32_t)sizeof(record->image_id));
  record->frame_count = out_frames;
  tracera_crash_copy_fixed(record->crash_report_id, (uint32_t)sizeof(record->crash_report_id),
                           frozen_crash_report_id);
  record->process_id = (uint64_t)getpid();
  record->occurred_at_ms = tracera_crash_current_time_ms();

  (void)lseek(fd, 0, SEEK_SET);
  tracera_crash_write_all_fd(fd, record, sizeof(*record));
  (void)ftruncate(fd, (off_t)sizeof(*record));
  (void)fsync(fd);
}

static void tracera_kscrash_on_event(struct KSCrash_MonitorContext *monitorContext,
                                     KSCrash_ReportResult *result) {
  (void)result;
  if (monitorContext == NULL) return;
  if (!monitorContext->requirements.shouldWriteReport ||
      monitorContext->requirements.isCleanExit) {
    return;
  }
  if (monitorContext->monitorId != NULL &&
      strcmp(monitorContext->monitorId, "NSException") == 0) {
    tracera_exception_handle_kscrash_event(monitorContext);
    return;
  }
  record_mach_or_signal_crash(monitorContext);
}

void tracera_crash_ensure_kscrash_initialized(void) {
  ksdl_init();
  bool expected = false;
  if (atomic_compare_exchange_strong(&kscrash_callback_registered, &expected, true)) {
    kscm_setEventCallbackWithResult(tracera_kscrash_on_event);
  }
}

uint32_t tracera_crash_active_monitor_mask(void) {
  uint32_t mask = 0;
  const KSCrashMonitorAPI *mach_api = kscm_machexception_getAPI();
  if (mach_api != NULL && mach_api->isEnabled != NULL && mach_api->isEnabled(mach_api->context)) {
    mask |= TRACERA_CRASH_MONITOR_MACH_EXCEPTION;
  }
  const KSCrashMonitorAPI *signal_api = kscm_signal_getAPI();
  if (signal_api != NULL && signal_api->isEnabled != NULL &&
      signal_api->isEnabled(signal_api->context)) {
    mask |= TRACERA_CRASH_MONITOR_SIGNAL;
  }
  const KSCrashMonitorAPI *exc_api = kscm_nsexception_getAPI();
  if (exc_api != NULL && exc_api->isEnabled != NULL && exc_api->isEnabled(exc_api->context)) {
    mask |= TRACERA_CRASH_MONITOR_NSEXCEPTION;
  }
  return mask;
}

int tracera_crash_install(const char *path) {
  if (path == NULL || atomic_load(&tracera_fd) >= 0) return EINVAL;
  crash_recorded = 0;
  tracera_crash_ensure_kscrash_initialized();

  int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR);
  if (fd < 0) return errno;
  atomic_store(&tracera_fd, fd);

  (void)kscm_addMonitor(kscm_machexception_getAPI());
  (void)kscm_addMonitor(kscm_signal_getAPI());
  if (!kscm_enableMonitors()) {
    tracera_crash_uninstall();
    return EIO;
  }
  return 0;
}

int tracera_crash_peek(tracera_crash_record *record) {
  int fd = atomic_load(&tracera_fd);
  if (record == NULL || fd < 0) return EINVAL;
  if (lseek(fd, 0, SEEK_SET) < 0) return errno;
  ssize_t count = read(fd, record, sizeof(*record));
  if (count == 0) return ENOENT;
  if (count != (ssize_t)sizeof(*record) || record->version != TRACERA_CRASH_RECORD_VERSION) {
    return EPROTO;
  }
  return 0;
}

int tracera_crash_acknowledge(void) {
  int fd = atomic_load(&tracera_fd);
  if (fd < 0) return EINVAL;
  if (ftruncate(fd, 0) != 0) return errno;
  (void)fsync(fd);
  crash_recorded = 0;
  return 0;
}

int tracera_crash_consume(tracera_crash_record *record) {
  int rc = tracera_crash_peek(record);
  if (rc == EPROTO) {
    (void)tracera_crash_acknowledge();
    return EPROTO;
  }
  if (rc != 0) return rc;
  return tracera_crash_acknowledge();
}

void tracera_crash_uninstall(void) {
  kscm_removeMonitor(kscm_machexception_getAPI());
  kscm_removeMonitor(kscm_signal_getAPI());
  int fd = atomic_exchange(&tracera_fd, -1);
  if (fd >= 0) {
    (void)close(fd);
  }
  crash_recorded = 0;
}

static _Atomic(uint32_t) tracera_main_mach_thread = 0;

void tracera_crash_register_main_thread(void) {
  if (pthread_main_np() != 0) {
    atomic_store(&tracera_main_mach_thread, (uint32_t)mach_thread_self());
  }
}

int tracera_is_debugger_attached(void) {
  return ksdebug_isBeingTraced() ? 1 : 0;
}

int tracera_capture_main_thread_stack(tracera_hang_stack *out_stack) {
  if (out_stack == NULL) return EINVAL;
  memset(out_stack, 0, sizeof(*out_stack));
  if (ksdebug_isBeingTraced()) return EBUSY;

  uint32_t target = atomic_load(&tracera_main_mach_thread);
  uint32_t self_thread = (uint32_t)mach_thread_self();
  if (target == 0 || target == self_thread) return ENOENT;

  // Ensure KSCrash binary image cache is initialized BEFORE suspending main thread.
  ksdl_init();

  KSMachineContext machine_ctx;
  memset(&machine_ctx, 0, sizeof(machine_ctx));
  KSStackCursor cursor;
  memset(&cursor, 0, sizeof(cursor));

  uint64_t raw_addrs[TRACERA_CRASH_MAX_FRAMES];
  uint32_t count = 0;

  // Strictly pure-C stack-allocated capture while main thread is suspended.
  // Zero malloc, zero ObjC/Swift runtime calls, zero dyld locks.
  if (thread_suspend((thread_act_t)target) != KERN_SUCCESS) {
    return EPERM;
  }
  bool ok = ksmc_getContextForThread((KSThread)target, &machine_ctx, false);
  if (ok) {
    kssc_initWithUnwind(&cursor, TRACERA_CRASH_MAX_FRAMES, &machine_ctx);
    while (count < TRACERA_CRASH_MAX_FRAMES && cursor.advanceCursor(&cursor)) {
      uint64_t addr = (uint64_t)cursor.stackEntry.address;
      if (addr == 0) continue;
      if (count > 0 && addr == raw_addrs[count - 1]) continue;
      raw_addrs[count++] = addr;
    }
  }
  (void)thread_resume((thread_act_t)target);

  if (!ok || count == 0) return EIO;
  for (uint32_t i = 0; i < count; i++) {
    out_stack->frame_addresses[i] = raw_addrs[i];
    out_stack->frame_canonical_addresses[i] = raw_addrs[i];
    (void)tracera_crash_normalize_address_async_safe(
        raw_addrs[i],
        &out_stack->frame_canonical_addresses[i],
        out_stack->frame_image_ids[i],
        40);
  }
  out_stack->frame_count = count;
  return 0;
}

int tracera_gzip_compress(const uint8_t *input, size_t input_len,
                          uint8_t **output, size_t *output_len) {
  if (input == NULL || output == NULL || output_len == NULL || input_len == 0) {
    return EINVAL;
  }
  *output = NULL;
  *output_len = 0;

  z_stream strm;
  memset(&strm, 0, sizeof(strm));
  if (deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY) != Z_OK) {
    return EIO;
  }
  uLong bound = deflateBound(&strm, (uLong)input_len) + 32;
  uint8_t *buf = (uint8_t *)malloc((size_t)bound);
  if (buf == NULL) {
    deflateEnd(&strm);
    return ENOMEM;
  }
  strm.next_in = (Bytef *)input;
  strm.avail_in = (uInt)input_len;
  strm.next_out = (Bytef *)buf;
  strm.avail_out = (uInt)bound;

  int rc = deflate(&strm, Z_FINISH);
  size_t produced = (size_t)strm.total_out;
  deflateEnd(&strm);
  if (rc != Z_STREAM_END || produced == 0) {
    free(buf);
    return EIO;
  }
  *output = buf;
  *output_len = produced;
  return 0;
}

void tracera_gzip_free(uint8_t *ptr) {
  free(ptr);
}
