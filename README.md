# pebblemuks

![emery_screen](resources/screens/emery/emery_1.png)
![emery_screen](resources/screens/emery/emery_2.png)
![emery_screen](resources/screens/emery/emery_3.png)
![emery_screen](resources/screens/emery/emery_5.png)

A [gomuks](https://github.com/gomuks/gomuks) frontend for the Pebble Time 2 (emery) and Pebble Round 2 (gabbro)

- Room list with unread rooms first (mentions on top, red pill), plus
  favourites. Muted and low priority rooms are hidden unless they mention you.
  An "All rooms" view lists every room by recent activity, 15 per page.
- Timeline with the latest messages: sender in a colour, 24-hour time, plain
  text, `[image]`/`[file]` placeholders, reactions, applied edits.
- Reply to the selected message, or send a new message: by voice (dictation
  with a 3-second preview you can cancel) or with a quick reply. Replies are
  Matrix rich replies, and the timeline shows which message a reply answers.
- Reactions and mark-as-read.
- Reaching the bottom of a room sends a read receipt through gomuks.
- Buzz and red backlight tint for new mentions, a tick and green tint when a
  message is sent (tints need the RGB backlight of the Pebble Time 2).

The app only runs while it is open on the watch. For notifications while it
is closed, keep using gomuks web/mobile notifications mirrored to the watch.

## What you need

- A gomuks backend that the phone can reach, logged in to Matrix and verified
  (do both once in gomuks web).
- The gomuks web username and password (not your Matrix password).
- The Pebble app on Android. iOS is not supported, the app sends the gomuks
  password on the WebSocket as a header, which needs the Android Pebble app.

## Install on your watch

1. In the Pebble app on your phone, turn on the developer connection. It shows
   the phone's IP address.
2. Build and install:
   ```sh
   pebble login
   pebble install --cloudpebble
   ```
3. In the Pebble app, open the pebblemuks settings and enter the server URL
   (the address you open gomuks web at), the username and the password.
4. Open pebblemuks on the watch.

The watch shows a message when the password is wrong, the server isn't
gomuks, or gomuks isn't logged in or verified yet.

## Controls

| Screen        | Up / Down             | Select      | Hold Select | Back   |
| ------------- | --------------------- | ----------- | ----------- | ------ |
| Rooms         | Move                  | Open room   |             | Exit   |
| Timeline      | Older / newer message | Action menu | Voice reply | Rooms  |
| Menus         | Move                  | Choose      |             | Close  |
| Voice preview |                       | Send now    |             | Cancel |

Touch: tap a row or a menu item, tap the timeline for the action menu, swipe
up/down to scroll, swipe right to go back. Touch is not exercised by the
emulator tooling, so it has only been checked against the API docs.

## Limitations

- The watch's system font has no Cyrillic, Greek or CJK glyphs; those show as
  boxes. Latin text and emoji render.
- The watch has 128 kB of app RAM, and the compiled app takes a large part
  of it, so it holds little data: up to 25 messages for the open room (15 on
  open, 10 more when you scroll past the top), up to 20 unread rooms (15 by
  default) and one page of 15 rooms in the all-rooms view. When free heap
  drops below 8 kB it drops the messages furthest from the one you're
  reading. Nothing is cached on the watch; the phone keeps the room list.

## AI Disclaimer

This entire thing was written by Claude. The icons were made by me.
