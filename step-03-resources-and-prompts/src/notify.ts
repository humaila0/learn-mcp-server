import type { ServerNotifier } from "@modelcontextprotocol/server";

/**
 * Notifications are published on the handler's in-process event bus. That bus
 * lives inside one Worker instance (isolate), so `resourcesChanged()` only
 * reaches clients whose `subscriptions/listen` stream is open on that same
 * instance. Cloudflare may run many instances, so a client connected to another
 * one will not hear the change. This is acceptable here: the notification is a
 * courtesy, and every client can still call `resources/list` itself. Fixing it
 * properly needs a shared bus (for example a Durable Object), which is why the
 * notes store itself never relies on memory.
 */
let notifier: ServerNotifier | undefined;

/** Called once at startup with the handler's notifier. */
export function setNotifier(next: ServerNotifier): void {
  notifier = next;
}

/** Tells subscribed clients that the list of note resources changed. */
export function notesChanged(): void {
  notifier?.resourcesChanged();
}
