#ifndef TRACERA_CRASH_H
#define TRACERA_CRASH_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define TRACERA_CRASH_MAX_FRAMES 64
#define TRACERA_CRASH_MAX_IMAGES 256

#define TRACERA_CRASH_MONITOR_MACH_EXCEPTION (1u << 0)
#define TRACERA_CRASH_MONITOR_SIGNAL (1u << 1)
#define TRACERA_CRASH_MONITOR_NSEXCEPTION (1u << 2)

typedef struct {
  uint64_t load_address;
  uint64_t size_bytes;
  int64_t slide;
  char uuid[40];
  char arch[24];
  char name[128];
} tracera_binary_image;

typedef struct {
  uint32_t version;
  int32_t signal_number;
  int32_t signal_code;
  uint32_t frame_count;
  uint64_t fault_address;
  uint64_t program_counter;
  uint64_t canonical_program_counter;
  uint64_t process_id;
  uint64_t occurred_at_ms;
  char image_id[40];
  char crash_report_id[64];
  uint64_t frame_addresses[TRACERA_CRASH_MAX_FRAMES];
  uint64_t frame_canonical_addresses[TRACERA_CRASH_MAX_FRAMES];
  char frame_image_ids[TRACERA_CRASH_MAX_FRAMES][40];
} tracera_crash_record;

typedef struct {
  uint32_t version;
  uint32_t frame_count;
  uint64_t occurred_at_ms;
  uint64_t program_counter;
  uint64_t canonical_program_counter;
  char image_id[40];
  char crash_report_id[64];
  char name[160];
  char reason[512];
  uint64_t frame_addresses[TRACERA_CRASH_MAX_FRAMES];
  uint64_t frame_canonical_addresses[TRACERA_CRASH_MAX_FRAMES];
  char frame_image_ids[TRACERA_CRASH_MAX_FRAMES][40];
} tracera_exception_record;

int tracera_crash_install(const char *path);
void tracera_crash_set_report_id(const char *crash_report_id);
const char *tracera_crash_current_report_id(void);
int tracera_crash_peek(tracera_crash_record *record);
int tracera_crash_acknowledge(void);
int tracera_crash_consume(tracera_crash_record *record);
int tracera_crash_main_image_id(char *destination, uint32_t capacity);
uint32_t tracera_crash_copy_binary_images(tracera_binary_image *destination, uint32_t max_count);
int tracera_crash_normalize_address(uint64_t address, uint64_t *canonical_address,
                                    char *image_id, uint32_t image_id_capacity);
uint32_t tracera_crash_active_monitor_mask(void);
void tracera_crash_uninstall(void);

typedef struct {
  uint32_t frame_count;
  uint64_t frame_addresses[TRACERA_CRASH_MAX_FRAMES];
  uint64_t frame_canonical_addresses[TRACERA_CRASH_MAX_FRAMES];
  char frame_image_ids[TRACERA_CRASH_MAX_FRAMES][40];
} tracera_hang_stack;

int tracera_exception_install(const char *path);
int tracera_exception_peek(tracera_exception_record *record);
int tracera_exception_acknowledge(void);
int tracera_exception_consume(tracera_exception_record *record);
void tracera_exception_uninstall(void);
int tracera_exception_was_recorded(void);

void tracera_crash_register_main_thread(void);
int tracera_capture_main_thread_stack(tracera_hang_stack *out_stack);
int tracera_is_debugger_attached(void);
int tracera_gzip_compress(const uint8_t *input, size_t input_len,
                          uint8_t **output, size_t *output_len);
void tracera_gzip_free(uint8_t *ptr);

#ifdef __cplusplus
}
#endif

#endif
