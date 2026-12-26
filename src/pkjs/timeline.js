// Turns gomuks database events into the small message records the watch
// shows. Rich HTML, avatars and media are dropped; media becomes a short
// placeholder such as "[image]".

var MAX_BODY_CHARS = 200;
var MAX_PREVIEW_CHARS = 80;
var MAX_NAME_CHARS = 32;
var COLOR_COUNT = 10;
var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Same hash as gomuks web (getUserColorIndex in web/src/api/media.ts), so a
// sender gets the same colour slot on the watch as in the web client.
function userColorIndex(userId) {
  var sum = 0;
  var s = String(userId || "");
  for (var i = 0; i < s.length; i++) sum += s.charCodeAt(i);
  return sum % COLOR_COUNT;
}

// "@alice:example.org" -> "alice"
function localpart(userId) {
  var s = String(userId || "");
  var colon = s.indexOf(":");
  return (s.charAt(0) === "@" ? s.slice(1, colon === -1 ? undefined : colon) : s) || s;
}

function clip(text, max) {
  // Count code points, so an emoji isn't cut in half.
  var chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max - 1).join("").replace(/\s+$/, "") + "\u2026";
}

function cleanText(text) {
  return String(text == null ? "" : text)
    // Strip control characters except newline and tab.
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/\t/g, " ")
    .replace(/[ \u00A0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Replies sent by older clients start with a "> <@user> quoted text" block
// followed by a blank line.
function stripReplyFallback(body) {
  var lines = String(body).split("\n");
  if (!lines.length || lines[0].indexOf("> ") !== 0) return body;
  var i = 0;
  while (i < lines.length && lines[i].indexOf(">") === 0) i++;
  if (i < lines.length && lines[i] === "") i++;
  return lines.slice(i).join("\n");
}

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

// 24-hour time. Messages from earlier days get a short day prefix so a
// timestamp is never ambiguous.
function formatTime(ts, now) {
  var d = new Date(ts);
  var n = new Date(now == null ? Date.now() : now);
  var hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  var startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  if (d.getTime() >= startOfToday) return hm;
  if (d.getTime() >= startOfToday - 6 * 86400000) return DAYS[d.getDay()] + " " + hm;
  return d.getDate() + "." + (d.getMonth() + 1) + ". " + hm;
}

function eventType(evt) {
  return evt.decrypted_type || evt.type;
}

function eventContent(evt) {
  return evt.decrypted || evt.content || {};
}

function isStateEvent(evt) {
  return evt.state_key !== undefined && evt.state_key !== null;
}

function relationOf(content) {
  return (content && content["m.relates_to"]) || {};
}

function isEdit(evt) {
  return evt.relation_type === "m.replace" || relationOf(eventContent(evt)).rel_type === "m.replace";
}

function mediaLabel(content, label) {
  var body = typeof content.body === "string" ? content.body.trim() : "";
  var filename = typeof content.filename === "string" ? content.filename : "";
  // With a separate filename, `body` is a caption.
  if (filename && body && body !== filename) return label + " " + body;
  return label;
}

// Text for a message content object (m.room.message or m.new_content).
function messageText(content, senderName) {
  var msgtype = content.msgtype;
  var body = typeof content.body === "string" ? content.body : "";
  switch (msgtype) {
    case "m.image":
      return mediaLabel(content, "[image]");
    case "m.video":
      return mediaLabel(content, "[video]");
    case "m.audio":
      if (content["org.matrix.msc3245.voice"] || content["org.matrix.msc3245.voice.v2"]) return "[voice message]";
      return mediaLabel(content, "[audio]");
    case "m.file":
      return "[file] " + (content.filename || body || "attachment");
    case "m.location":
      return "[location]";
    case "m.emote":
      return "* " + senderName + " " + stripReplyFallback(body);
    case "m.text":
    case "m.notice":
    default:
      if (!body) return msgtype ? "[message]" : "";
      return stripReplyFallback(body);
  }
}

// Returns the display text of an event, or null if the event isn't shown in
// the timeline (state events, reactions, edits, redactions, ...).
// `related` maps event rowid -> event, used to apply the latest edit.
function eventText(evt, senderName, related) {
  if (!evt || isStateEvent(evt)) return null;
  if (evt.redacted_by) return null;
  if (isEdit(evt)) return null;
  var type = eventType(evt);
  var content = eventContent(evt);
  switch (type) {
    case "m.room.message": {
      var edit = evt.last_edit_rowid && related ? related[evt.last_edit_rowid] : null;
      if (edit) {
        var newContent = eventContent(edit)["m.new_content"];
        if (newContent && typeof newContent === "object") content = newContent;
      }
      return messageText(content, senderName);
    }
    case "m.sticker":
      return content.body ? "[sticker] " + content.body : "[sticker]";
    case "m.room.encrypted":
      return evt.decryption_error ? "[unable to decrypt]" : "[encrypted]";
    case "m.poll.start":
    case "org.matrix.msc3381.poll.start": {
      var poll = content["org.matrix.msc3381.poll.start"] || content["m.poll"] || {};
      var question = poll.question || {};
      var q = question["org.matrix.msc1767.text"] || question.body || question["m.text"] || "";
      return "[poll] " + (typeof q === "string" ? q : "");
    }
    default:
      return null;
  }
}

// "👍 3  ❤️ 1" for the most used reactions.
function reactionSummary(reactions, limit) {
  if (!reactions) return "";
  var keys = Object.keys(reactions).filter(function (k) {
    return reactions[k] > 0;
  });
  keys.sort(function (a, b) {
    return reactions[b] - reactions[a];
  });
  return keys.slice(0, limit || 3).map(function (k) {
    return clip(k, 8) + " " + reactions[k];
  }).join("  ");
}

// The event a message replies to, unless it is only a thread fallback.
function replyTargetId(evt) {
  var rel = relationOf(eventContent(evt));
  var inReply = rel["m.in_reply_to"];
  if (!inReply || typeof inReply.event_id !== "string") return "";
  if (rel.rel_type === "m.thread" && rel.is_falling_back) return "";
  return inReply.event_id;
}

// Thread root of an event, so a reply to it stays in its thread.
function threadRoot(evt) {
  var rel = relationOf(eventContent(evt));
  return rel.rel_type === "m.thread" && typeof rel.event_id === "string" ? rel.event_id : "";
}

var MAX_QUOTE_CHARS = 40;

// Converts one event to the watch message record:
//   i   event rowid (the id the watch refers back with)
//   s   sender display name
//   c   sender colour slot 0-9
//   t   time label ("14:02", "Tue 09:15")
//   b   body text
//   me  1 for the user's own messages
//   r   reaction summary
//   q   for replies, "Name: text" of the message replied to; qc its colour
// ctx: { ownUserId, names: {userId: displayname}, related: {rowid: event},
//        lookup(eventId) -> event, now }
function toWatchMessage(evt, ctx) {
  ctx = ctx || {};
  var sender = evt.sender;
  var name = (ctx.names && ctx.names[sender]) || localpart(sender);
  var text = eventText(evt, name, ctx.related);
  if (text === null) return null;
  text = cleanText(text);
  if (!text) return null;
  var msg = {
    i: evt.rowid,
    s: clip(cleanText(name), MAX_NAME_CHARS),
    c: userColorIndex(sender),
    t: formatTime(evt.timestamp, ctx.now),
    b: clip(text, MAX_BODY_CHARS),
  };
  if (sender && sender === ctx.ownUserId) msg.me = 1;
  var reactions = reactionSummary(evt.reactions);
  if (reactions) msg.r = reactions;
  var targetId = replyTargetId(evt);
  if (targetId) {
    var target = ctx.lookup ? ctx.lookup(targetId) : null;
    if (target) {
      var targetName = target.sender === ctx.ownUserId ? "You" :
        (ctx.names && ctx.names[target.sender]) || localpart(target.sender);
      var targetText = eventText(target, targetName, ctx.related);
      targetText = targetText === null ? "[message]" : cleanText(targetText).replace(/\s*\n\s*/g, " ");
      msg.q = clip(targetName + ": " + targetText, MAX_QUOTE_CHARS);
      msg.qc = userColorIndex(target.sender);
    } else {
      msg.q = "Reply to an older message";
    }
  }
  return msg;
}

// One-line preview for the room list: "Alice: text".
function previewText(evt, senderName, related, ownUserId) {
  var text = eventText(evt, senderName, related);
  if (text === null) return "";
  text = cleanText(text).replace(/\s*\n\s*/g, " ");
  if (!text) return "";
  var who = evt.sender === ownUserId ? "You" : senderName;
  if (eventType(evt) === "m.room.message" && eventContent(evt).msgtype === "m.emote") {
    return clip(text, MAX_PREVIEW_CHARS);
  }
  return clip(who + ": " + text, MAX_PREVIEW_CHARS);
}

function memberName(evt) {
  if (!evt || evt.type !== "m.room.member") return null;
  var content = evt.content || {};
  if (content.membership && content.membership !== "join" && content.membership !== "invite") return null;
  return typeof content.displayname === "string" && content.displayname.trim() ? content.displayname.trim() : null;
}

module.exports = {
  MAX_BODY_CHARS: MAX_BODY_CHARS,
  userColorIndex: userColorIndex,
  localpart: localpart,
  clip: clip,
  cleanText: cleanText,
  stripReplyFallback: stripReplyFallback,
  formatTime: formatTime,
  eventType: eventType,
  eventContent: eventContent,
  isEdit: isEdit,
  relationOf: relationOf,
  eventText: eventText,
  reactionSummary: reactionSummary,
  replyTargetId: replyTargetId,
  threadRoot: threadRoot,
  toWatchMessage: toWatchMessage,
  previewText: previewText,
  memberName: memberName,
};
