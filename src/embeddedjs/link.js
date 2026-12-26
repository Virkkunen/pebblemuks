// Watch <-> phone messaging over AppMessage (pebble/message).
//
// Each phone message has TYPE (string), DATA (JSON string) and SEQ (number).
// The watch answers every one with {TYPE: "k", SEQ} once it has read it; the
// phone sends nothing new until then, because the inbox holds only one
// unread message. Long lists arrive as batches ({b, p, n, m: [...]}) and are
// joined here.
//
// Message can only send after the phone's PebbleKit JS has sent something
// (its ready handshake), and only one message is in flight at a time, so
// outgoing messages wait in a queue until onWritable.

import Message from "pebble/message";

// The phone splits lists into chunks that fit the inbox, so a small inbox
// only means more, smaller messages.
const INBOX = 1024;
const OUTBOX = 768;
const MAX_QUEUE = 12;

const link = {
	message: null,
	queue: [],
	writable: false,
	ready: false,
	lastSeq: -1,
	batches: {},
	handlers: null,

	start(handlers) {
		this.handlers = handlers;
		this.message = new Message({
			keys: ["TYPE", "DATA", "SEQ"],
			input: INBOX,
			output: OUTBOX,
			onReadable() {
				link.receive(this.read());
			},
			onWritable() {
				link.writable = true;
				if (!link.ready) {
					link.ready = true;
					link.handlers.onReady();
				}
				link.flush();
			},
			onSuspend() {
				link.writable = false;
			},
		});
	},

	get inbox() {
		return this.message ? this.message.input : INBOX;
	},

	// With `replace`, an unsent message of the same type is dropped first.
	send(type, data, replace = false) {
		if (replace) this.queue = this.queue.filter((entry) => entry.type !== type);
		this.queue.push({ type, data: JSON.stringify(data ?? {}) });
		if (this.queue.length > MAX_QUEUE) {
			const at = this.queue.findIndex((entry) => entry.type !== "k");
			if (at >= 0) this.queue.splice(at, 1);
		}
		this.flush();
	},

	ack(seq) {
		// Acks go first: the phone is waiting on them.
		this.queue.unshift({ type: "k", seq });
		this.flush();
	},

	flush() {
		if (!this.writable || !this.queue.length || !this.message) return;
		const entry = this.queue.shift();
		const map = new Map([["TYPE", entry.type]]);
		if (entry.seq !== undefined) map.set("SEQ", entry.seq);
		else map.set("DATA", entry.data);
		try {
			this.message.write(map);
			this.writable = false;
		} catch (e) {
			console.log("send failed: " + e);
			this.writable = false;
			this.queue.unshift(entry);
		}
	},

	receive(map) {
		if (!map) return;
		const type = map.get("TYPE");
		if (typeof type !== "string") return;
		const seq = map.get("SEQ");
		if (typeof seq === "number") {
			this.ack(seq);
			// A resend after a lost ack: already handled.
			if (seq === this.lastSeq) return;
			this.lastSeq = seq;
		}
		const raw = map.get("DATA");
		let data = {};
		if (typeof raw === "string" && raw) {
			try {
				data = JSON.parse(raw);
			} catch (e) {
				console.log("bad message " + type);
				return;
			}
		}
		if (typeof data.b === "number" && typeof data.n === "number") {
			data = this.join(type, data);
			if (!data) return;
		}
		try {
			this.handlers.onMessage(type, data);
		} catch (e) {
			console.log("handling " + type + " failed: " + e);
		}
	},

	join(type, part) {
		let batch = this.batches[type];
		if (part.p === 0 || !batch || batch.b !== part.b) {
			batch = this.batches[type] = { b: part.b, next: 0, items: [] };
		}
		if (part.p !== batch.next) {
			delete this.batches[type];
			return null;
		}
		if (Array.isArray(part.m)) {
			for (const item of part.m) batch.items.push(item);
		}
		batch.next++;
		if (batch.next < part.n) return null;
		delete this.batches[type];
		part.m = batch.items;
		return part;
	},
};

export default link;
