CREATE TABLE `consent_decisions` (
	`customer_id` text NOT NULL,
	`ledger_id` text NOT NULL,
	`session_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`purpose_id` text NOT NULL,
	`submission_id` text NOT NULL,
	`notice_version` text NOT NULL,
	`revision` integer NOT NULL,
	`choice` text NOT NULL,
	`source` text NOT NULL,
	`confirmation_status` text NOT NULL,
	`record_id` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	PRIMARY KEY(`customer_id`, `ledger_id`, `session_id`, `participant_id`, `purpose_id`),
	CONSTRAINT "consent_decisions_ledger_id_check" CHECK(ledger_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "consent_decisions_revision_check" CHECK(typeof(revision) = 'integer' AND revision > 0),
	CONSTRAINT "consent_decisions_choice_check" CHECK(choice IN ('accept', 'decline', 'withdraw')),
	CONSTRAINT "consent_decisions_source_check" CHECK(source IN ('fake-ledger', 'ledger')),
	CONSTRAINT "consent_decisions_confirmation_status_check" CHECK(confirmation_status IN ('pending', 'confirmed', 'failed', 'unknown')),
	CONSTRAINT "consent_decisions_check" CHECK(record_id IS NULL OR confirmation_status IN ('pending', 'confirmed')),
	CONSTRAINT "consent_decisions_check1" CHECK(record_id IS NOT NULL OR confirmation_status <> 'confirmed')
);
--> statement-breakpoint
CREATE TABLE `consent_receipts` (
	`submission_id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`ledger_id` text NOT NULL,
	`session_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`purpose_id` text NOT NULL,
	`confirmation_status` text NOT NULL,
	`record_id` text,
	`choice` text,
	`notice_version` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "consent_receipts_ledger_id_check" CHECK(ledger_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "consent_receipts_created_at_check" CHECK(created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "consent_receipts_confirmation_status_check" CHECK(confirmation_status IN ('pending', 'confirmed', 'failed', 'unknown')),
	CONSTRAINT "consent_receipts_choice_check" CHECK(choice IN ('accept', 'decline', 'withdraw')),
	CONSTRAINT "consent_receipts_check" CHECK(record_id IS NOT NULL OR confirmation_status <> 'confirmed'),
	CONSTRAINT "consent_receipts_check1" CHECK((confirmation_status = 'confirmed') = (choice IS NULL AND notice_version IS NULL))
);
--> statement-breakpoint
CREATE INDEX `consent_receipts_session_idx` ON `consent_receipts` (`customer_id`,`ledger_id`,`session_id`,`participant_id`,`purpose_id`);--> statement-breakpoint
CREATE INDEX `consent_receipts_participant_idx` ON `consent_receipts` (`customer_id`,`ledger_id`,`participant_id`);--> statement-breakpoint
CREATE INDEX `consent_receipts_unresolved_idx` ON `consent_receipts` (`customer_id`,`ledger_id`,`created_at`) WHERE confirmation_status <> 'confirmed';--> statement-breakpoint
CREATE TABLE `recording_jobs` (
	`egress_id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`ledger_id` text NOT NULL,
	`session_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`purpose_id` text NOT NULL,
	`requested_path` text,
	`storage_reference` text,
	`status` text NOT NULL,
	`stop_requested` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "recording_jobs_ledger_id_check" CHECK(ledger_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "recording_jobs_created_at_check" CHECK(created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "recording_jobs_status_check" CHECK(status IN ('starting', 'active', 'ending', 'complete', 'failed', 'aborted', 'limit_reached', 'unrecognized')),
	CONSTRAINT "recording_jobs_stop_requested_check" CHECK(stop_requested IN (0, 1))
);
--> statement-breakpoint
CREATE INDEX `recording_jobs_session_idx` ON `recording_jobs` (`customer_id`,`ledger_id`,`session_id`,`participant_id`);--> statement-breakpoint
CREATE INDEX `recording_jobs_participant_idx` ON `recording_jobs` (`customer_id`,`ledger_id`,`participant_id`);--> statement-breakpoint
CREATE INDEX `recording_jobs_unfinished_idx` ON `recording_jobs` (`customer_id`,`ledger_id`,`created_at`) WHERE status IN ('starting', 'active', 'ending', 'unrecognized');--> statement-breakpoint
CREATE TABLE `recording_starts` (
	`recording_id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`ledger_id` text NOT NULL,
	`session_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`purpose_id` text NOT NULL,
	`requested_path` text,
	`requested_at` text NOT NULL,
	`outcome` text NOT NULL,
	`egress_id` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "recording_starts_ledger_id_check" CHECK(ledger_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "recording_starts_requested_at_check" CHECK(requested_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "recording_starts_outcome_check" CHECK(outcome IN ('requested', 'started', 'not-started', 'unmatched')),
	CONSTRAINT "recording_starts_check" CHECK((outcome = 'started') = (egress_id IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recording_starts_unresolved_idx` ON `recording_starts` (`customer_id`,`ledger_id`,`session_id`,`participant_id`) WHERE outcome = 'requested';--> statement-breakpoint
CREATE INDEX `recording_starts_session_idx` ON `recording_starts` (`customer_id`,`ledger_id`,`session_id`,`participant_id`);--> statement-breakpoint
CREATE INDEX `recording_starts_participant_idx` ON `recording_starts` (`customer_id`,`ledger_id`,`participant_id`);