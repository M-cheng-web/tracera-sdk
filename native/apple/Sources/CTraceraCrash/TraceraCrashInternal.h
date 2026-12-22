#ifndef TRACERA_CRASH_INTERNAL_H
#define TRACERA_CRASH_INTERNAL_H

#include <stddef.h>
#include <stdint.h>

#include "KSCrashMonitorContext.h"
#include "TraceraCrash.h"

#ifdef __cplusplus
extern "C" {
#endif

void tracera_crash_ensure_kscrash_initialized(void);
void tracera_crash_write_all_fd(int fd, const void *buffer, size_t length);
uint64_t tracera_crash_current_time_ms(void);
void tracera_crash_copy_fixed(char *destination, uint32_t capacity, const char *source);
int tracera_crash_normalize_address_async_safe(uint64_t address, uint64_t *canonical_address,
                                               char *image_id, uint32_t image_id_capacity);
void tracera_exception_handle_kscrash_event(struct KSCrash_MonitorContext *monitorContext);

#ifdef __cplusplus
}
#endif

#endif
