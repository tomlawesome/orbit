import type { ApiRoute } from "@/server/http/router";

/**
 * Every route the engine serves (#1326, ADR-0035 F), by the route id
 * SvelteKit gave it. Each import is spelled out, so the bundler can make each
 * handler a chunk of its own, loaded on its first request.
 */
export const routes: ApiRoute[] = [
  { id: "/api/about", load: () => import("./routes/about") },
  { id: "/api/admin/archive-storage", load: () => import("./routes/admin/archive-storage") },
  { id: "/api/admin/contact", load: () => import("./routes/admin/contact") },
  { id: "/api/admin/documents/health", load: () => import("./routes/admin/documents/health") },
  { id: "/api/admin/documents/rotation", load: () => import("./routes/admin/documents/rotation") },
  { id: "/api/admin/health", load: () => import("./routes/admin/health") },
  { id: "/api/admin/mail-limit", load: () => import("./routes/admin/mail-limit") },
  { id: "/api/admin/mailbox", load: () => import("./routes/admin/mailbox") },
  { id: "/api/admin/maintenance", load: () => import("./routes/admin/maintenance") },
  { id: "/api/admin/operations", load: () => import("./routes/admin/operations") },
  { id: "/api/admin/operations/document-jobs/[jobId]", load: () => import("./routes/admin/operations/document-jobs/[jobId]") },
  { id: "/api/admin/operations/imap-test", load: () => import("./routes/admin/operations/imap-test") },
  { id: "/api/admin/operations/smtp-test", load: () => import("./routes/admin/operations/smtp-test") },
  { id: "/api/admin/provider-links", load: () => import("./routes/admin/provider-links") },
  { id: "/api/admin/provider-links/remove", load: () => import("./routes/admin/provider-links/remove") },
  { id: "/api/admin/recovery-bundle", load: () => import("./routes/admin/recovery-bundle") },
  { id: "/api/admin/sending", load: () => import("./routes/admin/sending") },
  { id: "/api/admin/systems", load: () => import("./routes/admin/systems") },
  { id: "/api/admin/upload-limit", load: () => import("./routes/admin/upload-limit") },
  { id: "/api/admin/users", load: () => import("./routes/admin/users") },
  { id: "/api/admin/users/[userId]/email", load: () => import("./routes/admin/users/[userId]/email") },
  { id: "/api/admin/users/[userId]/setup-link", load: () => import("./routes/admin/users/[userId]/setup-link") },
  { id: "/api/health", load: () => import("./routes/health") },
  { id: "/api/reviewed-intake/approve", load: () => import("./routes/reviewed-intake/approve") },
  { id: "/api/settings/mail-relay", load: () => import("./routes/settings/mail-relay") },
  { id: "/api/settings/mail-relay/senders", load: () => import("./routes/settings/mail-relay/senders") },
  { id: "/api/settings/mail-relay/senders/[id]", load: () => import("./routes/settings/mail-relay/senders/[id]") },
  { id: "/api/settings/mail-relay/verification", load: () => import("./routes/settings/mail-relay/verification") },
  { id: "/api/settings/mail-relay/verify", load: () => import("./routes/settings/mail-relay/verify") },
  { id: "/api/settings/reminders", load: () => import("./routes/settings/reminders") },
  { id: "/api/settings/sent", load: () => import("./routes/settings/sent") },
  { id: "/api/settings/tour", load: () => import("./routes/settings/tour") },
  { id: "/api/system-status", load: () => import("./routes/system-status") },
  { id: "/api/whats-new", load: () => import("./routes/whats-new") },
  { id: "/api/whats-new/dismiss", load: () => import("./routes/whats-new/dismiss") },
];
