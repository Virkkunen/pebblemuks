#include <pebble.h>
#include <stdint.h>

// Backlight helpers exposed to JavaScript through the Alloy FFI (see the
// "ffi" block in src/embeddedjs/manifest.json). Alloy's watch.light() can only
// switch the light on and off; tinting needs the C Light API.

// Tints the RGB backlight (Pebble Time 2) with 0x00RRGGBB and turns it on for
// the normal auto-off interval. Returns 1 when the watch has an RGB backlight,
// 0 otherwise, in which case the light is left alone: the white LED on the
// Pebble Round 2 cannot show a status colour.
int32_t pm_backlight_flash(uint32_t rgb) {
#if defined(PBL_RGB_BACKLIGHT)
  light_set_color_rgb888(rgb);
  light_enable_interaction();
  return 1;
#else
  (void)rgb;
  return 0;
#endif
}

// Returns the backlight to the user's chosen colour, so a status tint does not
// stick to later wrist flicks or button presses.
void pm_backlight_reset(void) {
#if defined(PBL_RGB_BACKLIGHT)
  light_set_system_color();
#endif
}
