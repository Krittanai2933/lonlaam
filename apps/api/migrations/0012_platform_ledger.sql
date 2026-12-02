CREATE TABLE `ledger_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`direction` text NOT NULL,
	`category` text NOT NULL,
	`amount` integer NOT NULL,
	`currency` text NOT NULL,
	`btc_thb_rate` integer,
	`amount_sats` integer NOT NULL,
	`occurred_on` text NOT NULL,
	`title` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`receipt_key` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "ledger_entries_direction_check" CHECK("ledger_entries"."direction" IN ('income', 'expense')),
	CONSTRAINT "ledger_entries_currency_check" CHECK("ledger_entries"."currency" IN ('SAT', 'THB')),
	CONSTRAINT "ledger_entries_amount_check" CHECK("ledger_entries"."amount" > 0),
	CONSTRAINT "ledger_entries_amount_sats_check" CHECK("ledger_entries"."amount_sats" > 0),
	CONSTRAINT "ledger_entries_rate_check" CHECK(("ledger_entries"."currency" = 'SAT' AND "ledger_entries"."btc_thb_rate" IS NULL AND "ledger_entries"."amount_sats" = "ledger_entries"."amount") OR ("ledger_entries"."currency" = 'THB' AND "ledger_entries"."btc_thb_rate" > 0)),
	CONSTRAINT "ledger_entries_occurred_on_check" CHECK("ledger_entries"."occurred_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
--> statement-breakpoint
CREATE INDEX `ledger_entries_occurred_idx` ON `ledger_entries` (`occurred_on`,`created_at`);