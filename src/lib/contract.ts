/*
 * What the engine's routes answer, as the browser receives it (#1357,
 * ADR-0039 section 2). Types only: nothing here exists at run time.
 *
 * Every type is taken from the engine's own, never written out by hand, so a
 * change in the engine shows up in the web type check. Browser code and the
 * canned answers in web/src/lib/data/fixtures/ take their engine types from
 * here and from no other engine file.
 */
import type { WhatsNewAnswer as EngineWhatsNewAnswer } from "@/lib/whats-new";
import type { HouseholdWorkspace, ItemActivity as EngineItemActivity, WorkspaceState } from "@/lib/workspace";
import type { AboutFacts as EngineAboutFacts } from "@/server/about";
import type { AdministratorHealth } from "@/server/admin-health";
import type { getAdministratorOperations } from "@/server/admin-operations";
import type { CreatedHousehold, InstanceUser as EngineInstanceUser, InstanceUserList } from "@/server/admin-repository";
import type { ArchiveRetentionSettings } from "@/server/archive-retention";
import type { DocumentHealth as EngineDocumentHealth } from "@/server/document-health";
import type { AlreadyHeld as EngineAlreadyHeld, DocumentSummary as EngineDocumentSummary, ItemDocumentSummary as EngineItemDocumentSummary } from "@/server/document-repository";
import type { KekRotationStatus } from "@/server/documents/rotation-status";
import type { requestHouseholdDeletion } from "@/server/household-lifecycle";
import type { ApiCookies as EngineApiCookies, ApiEvent as EngineApiEvent, ApiHarness as EngineApiHarness, ApprovalView as EngineApprovalView, AvailabilityAnswer as EngineAvailabilityAnswer, HealthAnswer as EngineHealthAnswer, InstanceState as EngineInstanceState, InvitationAnswer as EngineInvitationAnswer, MaintenanceNotice as EngineMaintenanceNotice, SessionAnswer as EngineSessionAnswer, SetupLinkAnswer as EngineSetupLinkAnswer, SetupLinkView as EngineSetupLinkView, SignedOutAnswer as EngineSignedOutAnswer, SignInMethodsAnswer as EngineSignInMethodsAnswer } from "@/server/http/types";
import type { InstanceContactSettings } from "@/server/instance-contact";
import type { HouseholdInvitation } from "@/server/invitations";
import type { ItemDocumentInspectionResult } from "@/server/item-document-inspection";
import type { createJoinRequest, decideJoinRequest, PendingJoinRequest } from "@/server/join-requests";
import type { ProviderLinkRemoval, ProviderLinksPreview } from "@/server/local-credentials";
import type { setUserAddress } from "@/server/local-credentials/address";
import type { MailLimitSettings as EngineMailLimitSettings } from "@/server/mail-limit";
import type { getImapReview, listImapInbox } from "@/server/mail-in/imap-inbox";
import type { RelaySettings as EngineRelaySettings } from "@/server/mail-in/relay-settings";
import type { addSenderAddress, requestSenderCheck } from "@/server/mail-in/sender-addresses";
import type { SendingSettingsView } from "@/server/mail-in/sending-settings";
import type { MailboxSettingsView } from "@/server/mail-in/mailbox-settings";
import type { SentNotification as EngineSentNotification } from "@/server/notification-history";
import type { importPortableArchive, PortableArchiveExportRow, PortableArchiveExportState, previewPortableImport, readPortableArchiveExportState } from "@/server/portable-archive-repository";
import type { RecoveryBundleStatus as EngineRecoveryBundleStatus } from "@/server/recovery-bundle-status";
import type { ReminderSettings as EngineReminderSettings } from "@/server/reminder-settings";
import type { SystemStatus as EngineSystemStatus } from "@/server/system-status";
import type { TourSettings as EngineTourSettings } from "@/server/tour-settings";
import type { UploadLimitSettings as EngineUploadLimitSettings } from "@/server/upload-limit";
import type { HouseholdMember, RegisteredUserCandidate } from "@/server/workspace-repository";

/** A value as JSON carries it: a Date arrives as a string, and nothing else changes. */
type Wire<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;

/** What a function a route calls resolves to, as JSON carries it. */
type AnswerOf<F extends (...args: never[]) => unknown> = Wire<Awaited<ReturnType<F>>>;

/** An answer that carries one engine value under one name, `{ [K]: T }`. */
type Named<K extends string, T> = Wire<Record<K, T>>;

/* ---- The workspace ---- */

/** The workspace itself. */
export type Workspace = Wire<WorkspaceState>;
export type Household = Workspace["households"][number];
export type WorkspaceItem = Wire<HouseholdWorkspace["items"][number]>;
export type WorkspaceSection = Wire<HouseholdWorkspace["sections"][number]>;
export type ItemActivity = Wire<EngineItemActivity>;
export type VisibleHousehold = Workspace["visibleHouseholds"][number];
export type RecoverableHousehold = Workspace["recoverableHouseholds"][number];

/* ---- An item's documents ---- */

/** One document as an upload, a removal or a restore answers it. */
export type DocumentSummary = Wire<EngineDocumentSummary>;
/** One document as an item's list answers it. */
export type ItemDocumentSummary = Wire<EngineItemDocumentSummary>;
export type AlreadyHeld = Wire<EngineAlreadyHeld>;
export type DocumentInspection = Wire<ItemDocumentInspectionResult>;

/* ---- The mail-in inbox ---- */

/** `GET /api/imap-inbox`. */
export type InboxAnswer = AnswerOf<typeof listImapInbox>;
export type InboxReceipt = InboxAnswer["receipts"][number];
export type InboxFiledEntry = InboxAnswer["filed"][number];
/** `GET /api/imap-inbox/{receiptId}`. */
export type ReceiptReview = AnswerOf<typeof getImapReview>;
export type PendingApproval = NonNullable<ReceiptReview["approval"]>;

/* ---- The mail-in relay ---- */

export type RelaySettings = Wire<EngineRelaySettings>;
/** `GET` and `PUT /api/settings/mail-relay`. */
export type RelayAnswer = Named<"relay", EngineRelaySettings>;
/** The sign-in sending address, as `sender` carries it. */
export type RelaySignInSender = NonNullable<RelaySettings["sender"]>;
/** One row of `senders`. */
export type RelaySenderRow = RelaySettings["senders"][number];
/** `POST /api/settings/mail-relay/senders`. */
export type SenderAddedAnswer = Wire<Pick<EngineRelaySettings, "senders"> & Pick<Awaited<ReturnType<typeof addSenderAddress>>, "checkSent" | "checkRefusal">>;
/** `POST /api/settings/mail-relay/verification`. */
export type SenderCheckAnswer = Wire<Pick<Awaited<ReturnType<typeof requestSenderCheck>>, "address" | "expiresAt">>;

/* ---- A household's people ---- */

export type Member = Wire<HouseholdMember>;
export type MemberCandidate = Wire<RegisteredUserCandidate>;
/** Every verb of `/api/households/{householdId}/members`. */
export type RosterAnswer = Wire<Record<"members", HouseholdMember[]> & Record<"candidates", RegisteredUserCandidate[]>>;
export type Invitation = Wire<HouseholdInvitation>;
export type JoinRequest = Wire<PendingJoinRequest>;
/** `POST /api/households/{householdId}/join-requests`. */
export type JoinRequestedAnswer = Named<"request", Awaited<ReturnType<typeof createJoinRequest>>>;
/** `POST /api/join-requests/{requestId}`. */
export type JoinDecidedAnswer = Named<"request", Awaited<ReturnType<typeof decideJoinRequest>>>;
/** `POST /api/households/{householdId}/lifecycle`, asking for deletion. */
export type DeletionRequestedAnswer = AnswerOf<typeof requestHouseholdDeletion>;

/* ---- The reader's own settings ---- */

export type ReminderSettings = Wire<EngineReminderSettings>;
/** `GET` and `PUT /api/settings/reminders`. */
export type RemindersAnswer = Named<"reminders", EngineReminderSettings>;
/** One row of `GET /api/settings/sent`. */
export type SentNotification = Wire<EngineSentNotification>;
export type TourSettings = Wire<EngineTourSettings>;

/* ---- Administration ---- */

export type InstanceUser = Wire<EngineInstanceUser>;
/** `GET /api/admin/users`: the engine's list, with its count under `totalUsers`. */
export type InstanceUsersAnswer = Wire<Pick<InstanceUserList, "users" | "truncated"> & Record<"totalUsers", InstanceUserList["totalCount"]>>;
/** `PUT /api/admin/users/{userId}/email`. */
export type UserAddressAnswer = Wire<Record<"user", EngineInstanceUser> & Pick<Awaited<ReturnType<typeof setUserAddress>>, "noticeError">>;
/** `POST /api/admin/systems`. */
export type SystemCreatedAnswer = Named<"household", CreatedHousehold>;

export type AdminHealth = Wire<AdministratorHealth>;
export type AdminServiceHealth = AdminHealth["services"][number];
/** `GET /api/admin/health`. */
export type AdminHealthAnswer = Named<"health", AdministratorHealth>;
export type DocumentHealth = Wire<EngineDocumentHealth>;
/** `GET /api/admin/documents/health`. */
export type DocumentHealthAnswer = Named<"health", EngineDocumentHealth>;
/** `GET /api/admin/documents/rotation`. */
export type RotationAnswer = Named<"rotation", KekRotationStatus>;
/** `GET /api/admin/recovery-bundle`. */
export type RecoveryBundleAnswer = Named<"recoveryBundle", EngineRecoveryBundleStatus>;
export type AdminOperations = AnswerOf<typeof getAdministratorOperations>;
export type AdminDocumentJob = AdminOperations["documentJobs"][number];

export type MailboxSettings = Wire<MailboxSettingsView>;
export type SendingSettings = Wire<SendingSettingsView>;
export type ContactSettings = Wire<InstanceContactSettings>;
export type UploadLimitSettings = Wire<EngineUploadLimitSettings>;
export type MailLimitSettings = Wire<EngineMailLimitSettings>;
export type ArchiveStorageSettings = Wire<ArchiveRetentionSettings>;

/* ---- The portable archive ---- */

/** An export job. Its status words are the stored row's, which the engine's own answer type widens to any string. */
export type ArchiveExportJob = Wire<Omit<PortableArchiveExportState, "status"> & Pick<PortableArchiveExportRow, "status">>;
/** `GET /api/households/{householdId}/portable-archives`. */
export type ArchiveExportAnswer = Wire<Pick<Awaited<ReturnType<typeof readPortableArchiveExportState>>, "latest">> & Record<"export", ArchiveExportJob | null>;
export type WrittenArchive = NonNullable<ArchiveExportAnswer["latest"]>;
export type ArchivePreview = AnswerOf<typeof previewPortableImport>;
export type ArchiveImportAnswer = AnswerOf<typeof importPortableArchive>;

/* ---- The instance ---- */

export type AboutFacts = Wire<EngineAboutFacts>;
/** `GET /api/about`. */
export type AboutAnswer = Named<"about", EngineAboutFacts>;
/** What the home page's load reads for the status drawer. */
export type SystemStatus = Wire<EngineSystemStatus>;
/** `GET /api/whats-new`. */
export type WhatsNewAnswer = Wire<EngineWhatsNewAnswer>;
export type WhatsNewRelease = WhatsNewAnswer["releases"][number];

/** `GET /api/admin/provider-links`. */
export type ProviderLinks = Wire<ProviderLinksPreview>;
/** `POST /api/admin/provider-links/remove`. */
export type ProviderRemoval = Wire<ProviderLinkRemoval>;

/* ---- What the page gates and the pages ask the engine (#1326) ---- */

/** `GET /api/auth/session`, signed in. It holds the CSRF token, so no page is ever handed it whole. */
export type SessionAnswer = EngineSessionAnswer;
/** `GET /api/auth/session`, signed out (401). */
export type SignedOutAnswer = EngineSignedOutAnswer;
/** `GET /api/auth/availability`. */
export type AvailabilityAnswer = EngineAvailabilityAnswer;
/** `GET /api/health`. */
export type HealthAnswer = EngineHealthAnswer;
/** `GET /api/auth/methods`. */
export type SignInMethodsAnswer = Wire<EngineSignInMethodsAnswer>;
/** `POST /api/admin/users/{userId}/setup-link`. */
export type SetupLinkAnswer = EngineSetupLinkAnswer;
/** `GET /api/instance/state`. */
export type InstanceState = EngineInstanceState;
/** `GET /api/maintenance`. */
export type MaintenanceNotice = EngineMaintenanceNotice;
/** `POST /api/invitations/begin` and `/redeem`. */
export type InvitationAnswer = EngineInvitationAnswer;
/** `POST /api/auth/local/setup/view`. */
export type SetupLinkView = EngineSetupLinkView;
/** `POST /api/auth/approve/view`. */
export type ApprovalView = EngineApprovalView;

/* ---- The engine's own front door (#1326): what the canned answers are handed ---- */

export type ApiCookies = EngineApiCookies;
export type ApiEvent = EngineApiEvent;
export type ApiHarness = EngineApiHarness;
