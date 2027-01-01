#include <stdlib.h>
#include <string.h>

#include <ghostty/vt.h>

#include "cvt.h"

struct cvt {
    GhosttyTerminal term;
};

static void limits(GhosttyTerminal term) {
    size_t bytes = 256u << 20, lines = 100000;
    ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &bytes);
    ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &lines);
}

cvt *cvt_new(uint16_t cols, uint16_t rows) {
    cvt *t = calloc(1, sizeof *t);
    if (!t || ghostty_terminal_new(NULL, &t->term, cols, rows) != GHOSTTY_SUCCESS) abort();
    limits(t->term);
    return t;
}

void cvt_free(cvt *t) {
    ghostty_terminal_free(t->term);
    free(t);
}

void cvt_write(cvt *t, const uint8_t *data, size_t len) {
    ghostty_terminal_vt_write(t->term, data, len);
}

void cvt_resize(cvt *t, uint16_t cols, uint16_t rows) {
    ghostty_terminal_resize(t->term, cols, rows, 8, 16);
}

bool cvt_restore(cvt *t, const uint8_t *data, size_t len, uint16_t cols, uint16_t rows) {
    GhosttySnapshotDecoder decoder = NULL;
    if (ghostty_snapshot_decoder_new_buf(NULL, &decoder, data, len) != GHOSTTY_SUCCESS) return false;
    GhosttyTerminal term = NULL;
    GhosttyResult result = ghostty_snapshot_decoder_decode(decoder, &term);
    ghostty_snapshot_decoder_free(decoder);
    if (result != GHOSTTY_SUCCESS) return false;
    ghostty_terminal_free(t->term);
    t->term = term;
    limits(term);
    cvt_resize(t, cols, rows);
    return true;
}

static void size_of_terminal(cvt *t, uint16_t *cols, uint16_t *rows) {
    ghostty_terminal_get(t->term, GHOSTTY_TERMINAL_DATA_COLS, cols);
    ghostty_terminal_get(t->term, GHOSTTY_TERMINAL_DATA_ROWS, rows);
}

static bool active_ref(cvt *t, uint16_t x, uint16_t y, GhosttyGridRef *out) {
    GhosttyPoint point = {0};
    point.tag = GHOSTTY_POINT_TAG_ACTIVE;
    point.value.coordinate.x = x;
    point.value.coordinate.y = y;
    *out = (GhosttyGridRef){0};
    out->size = sizeof *out;
    return ghostty_terminal_grid_ref(t->term, point, out) == GHOSTTY_SUCCESS;
}

char *cvt_text(cvt *t, bool history, size_t *len) {
    uint16_t cols = 0, rows = 0;
    size_of_terminal(t, &cols, &rows);
    GhosttySelection selection = {0};
    selection.size = sizeof selection;
    GhosttyFormatterTerminalOptions options = {0};
    options.size = sizeof options;
    options.emit = GHOSTTY_FORMATTER_FORMAT_PLAIN;
    options.trim = true;
    options.extra.size = sizeof options.extra;
    options.extra.screen.size = sizeof options.extra.screen;
    if (!history) {
        if (!active_ref(t, 0, 0, &selection.start) || !active_ref(t, cols - 1, rows - 1, &selection.end)) return NULL;
        options.selection = &selection;
    }
    GhosttyFormatter formatter = NULL;
    if (ghostty_formatter_terminal_new(NULL, &formatter, t->term, options) != GHOSTTY_SUCCESS) return NULL;
    uint8_t *out = NULL;
    size_t size = 0;
    GhosttyResult result = ghostty_formatter_format_alloc(formatter, NULL, &out, &size);
    ghostty_formatter_free(formatter);
    if (result != GHOSTTY_SUCCESS) return NULL;
    char *copy = malloc(size + 1);
    if (size) memcpy(copy, out, size);
    copy[size] = 0;
    ghostty_free(NULL, out, size);
    *len = size;
    return copy;
}

void cvt_text_free(char *text) { free(text); }

void cvt_cursor(cvt *t, uint16_t *x, uint16_t *y, bool *alternate) {
    int screen = 0;
    ghostty_terminal_get(t->term, GHOSTTY_TERMINAL_DATA_CURSOR_X, x);
    ghostty_terminal_get(t->term, GHOSTTY_TERMINAL_DATA_CURSOR_Y, y);
    ghostty_terminal_get(t->term, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &screen);
    *alternate = screen == 1;
}
