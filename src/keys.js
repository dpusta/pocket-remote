export const RemoteKeyCode = Object.freeze({
  KEYCODE_HOME: 3,
  KEYCODE_BACK: 4,
  KEYCODE_DPAD_UP: 19,
  KEYCODE_DPAD_DOWN: 20,
  KEYCODE_DPAD_LEFT: 21,
  KEYCODE_DPAD_RIGHT: 22,
  KEYCODE_DPAD_CENTER: 23,
  KEYCODE_VOLUME_UP: 24,
  KEYCODE_VOLUME_DOWN: 25,
  KEYCODE_POWER: 26,
  KEYCODE_ENTER: 66,
  KEYCODE_VOLUME_MUTE: 164,
});

export const RemoteDirection = Object.freeze({
  UNKNOWN_DIRECTION: 0,
  START_LONG: 1,
  END_LONG: 2,
  SHORT: 3,
});

export const KEY_MAP = Object.freeze({
  up: RemoteKeyCode.KEYCODE_DPAD_UP,
  down: RemoteKeyCode.KEYCODE_DPAD_DOWN,
  left: RemoteKeyCode.KEYCODE_DPAD_LEFT,
  right: RemoteKeyCode.KEYCODE_DPAD_RIGHT,
  enter: RemoteKeyCode.KEYCODE_DPAD_CENTER,
  keyboard_enter: RemoteKeyCode.KEYCODE_ENTER,
  back: RemoteKeyCode.KEYCODE_BACK,
  mute: RemoteKeyCode.KEYCODE_VOLUME_MUTE,
  home: RemoteKeyCode.KEYCODE_HOME,
  volume_up: RemoteKeyCode.KEYCODE_VOLUME_UP,
  volume_down: RemoteKeyCode.KEYCODE_VOLUME_DOWN,
});
