#include <pebble.h>

// Native wrapper for the Alloy (Moddable XS) JavaScript app in src/embeddedjs.
// The FFI table (fxBuildFFI) exposes the backlight helpers in backlight.c.
int main(void) {
  Window *w = window_create();
  window_stack_push(w, true);

  moddable_createMachine(&(ModdableCreationRecord){
    .recordSize = sizeof(ModdableCreationRecord),
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug,
#endif
    .fxBuildFFI = fxBuildFFI,
  });

  window_destroy(w);
  return 0;
}
