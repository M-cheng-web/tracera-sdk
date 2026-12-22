#import <Foundation/Foundation.h>

#include "TraceraCrash.h"
#include "TraceraCrashInternal.h"

#include "KSCrashMonitor.h"
#include "KSCrashMonitorContext.h"
#include "KSCrashMonitor_NSException.h"
#include "KSStackCursor.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#define TRACERA_EXCEPTION_RECORD_VERSION 4u

static _Atomic(int) exception_fd = -1;
static volatile sig_atomic_t exception_recorded = 0;
static tracera_exception_record async_safe_exception_record;

void tracera_exception_handle_kscrash_event(struct KSCrash_MonitorContext *monitorContext) {
  int fd = atomic_load(&exception_fd);
  if (monitorContext == NULL || fd < 0) return;

  exception_recorded = 1;
  tracera_exception_record *record = &async_safe_exception_record;
  memset(record, 0, sizeof(*record));
  record->version = TRACERA_EXCEPTION_RECORD_VERSION;
  record->occurred_at_ms = tracera_crash_current_time_ms();
  tracera_crash_copy_fixed(record->crash_report_id, (uint32_t)sizeof(record->crash_report_id),
                           tracera_crash_current_report_id());
  tracera_crash_copy_fixed(record->name, (uint32_t)sizeof(record->name),
                           monitorContext->NSException.name != NULL
                               ? monitorContext->NSException.name
                               : monitorContext->exceptionName);
  tracera_crash_copy_fixed(record->reason, (uint32_t)sizeof(record->reason),
                           monitorContext->crashReason);

  KSStackCursor *cursor = (KSStackCursor *)monitorContext->exceptionStackCursor;
  if (cursor == NULL) {
    cursor = (KSStackCursor *)monitorContext->stackCursor;
  }

  uint32_t out_frames = 0;
  if (cursor != NULL) {
    cursor->resetCursor(cursor);
    while (out_frames < TRACERA_CRASH_MAX_FRAMES && cursor->advanceCursor(cursor)) {
      uint64_t addr = (uint64_t)cursor->stackEntry.address;
      if (addr == 0) continue;
      record->frame_addresses[out_frames] = addr;
      record->frame_canonical_addresses[out_frames] = addr;
      (void)tracera_crash_normalize_address_async_safe(
          addr, &record->frame_canonical_addresses[out_frames],
          record->frame_image_ids[out_frames], 40);
      out_frames++;
    }
  }
  record->frame_count = out_frames;
  if (out_frames > 0) {
    record->program_counter = record->frame_addresses[0];
    record->canonical_program_counter = record->frame_canonical_addresses[0];
    tracera_crash_copy_fixed(record->image_id, (uint32_t)sizeof(record->image_id),
                             record->frame_image_ids[0]);
  }

  (void)lseek(fd, 0, SEEK_SET);
  tracera_crash_write_all_fd(fd, record, sizeof(*record));
  (void)ftruncate(fd, (off_t)sizeof(*record));
  (void)fsync(fd);
}

int tracera_exception_install(const char *path) {
  if (path == NULL || atomic_load(&exception_fd) >= 0) return EINVAL;
  exception_recorded = 0;
  tracera_crash_ensure_kscrash_initialized();

  int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR);
  if (fd < 0) return errno;
  atomic_store(&exception_fd, fd);

  (void)kscm_addMonitor(kscm_nsexception_getAPI());
  if (!kscm_enableMonitors()) {
    tracera_exception_uninstall();
    return EIO;
  }
  return 0;
}

int tracera_exception_peek(tracera_exception_record *record) {
  int fd = atomic_load(&exception_fd);
  if (record == NULL || fd < 0) return EINVAL;
  if (lseek(fd, 0, SEEK_SET) < 0) return errno;
  ssize_t count = read(fd, record, sizeof(*record));
  if (count == 0) return ENOENT;
  if (count != (ssize_t)sizeof(*record) || record->version != TRACERA_EXCEPTION_RECORD_VERSION) {
    return EPROTO;
  }
  return 0;
}

int tracera_exception_acknowledge(void) {
  int fd = atomic_load(&exception_fd);
  if (fd < 0) return EINVAL;
  if (ftruncate(fd, 0) != 0) return errno;
  (void)fsync(fd);
  exception_recorded = 0;
  return 0;
}

int tracera_exception_consume(tracera_exception_record *record) {
  int rc = tracera_exception_peek(record);
  if (rc == EPROTO) {
    (void)tracera_exception_acknowledge();
    return EPROTO;
  }
  if (rc != 0) return rc;
  return tracera_exception_acknowledge();
}

void tracera_exception_uninstall(void) {
  kscm_removeMonitor(kscm_nsexception_getAPI());
  int fd = atomic_exchange(&exception_fd, -1);
  if (fd >= 0) {
    (void)close(fd);
  }
  exception_recorded = 0;
}

int tracera_exception_was_recorded(void) {
  return exception_recorded == 0 ? 0 : 1;
}
