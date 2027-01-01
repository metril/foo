#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* The little of libghostty-vt a test terminal needs. Not thread safe. */
typedef struct cvt cvt;

cvt *cvt_new(uint16_t cols, uint16_t rows);
void cvt_free(cvt *t);
void cvt_write(cvt *t, const uint8_t *data, size_t len);
void cvt_resize(cvt *t, uint16_t cols, uint16_t rows);
/* Replaces the terminal with the snapshot's, then gives it this size. */
bool cvt_restore(cvt *t, const uint8_t *data, size_t len, uint16_t cols, uint16_t rows);
/* Plain text of the visible screen, or with history. Free with cvt_text_free. */
char *cvt_text(cvt *t, bool history, size_t *len);
void cvt_text_free(char *text);
void cvt_cursor(cvt *t, uint16_t *x, uint16_t *y, bool *alternate);
