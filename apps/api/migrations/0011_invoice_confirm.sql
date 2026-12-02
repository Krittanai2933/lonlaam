ALTER TABLE `invoices` ADD `confirm` text;--> statement-breakpoint
UPDATE `invoices` SET `confirm` = json_object('method', 'lud21', 'verifyUrl', `verify_url`);--> statement-breakpoint
ALTER TABLE `invoices` DROP COLUMN `verify_url`;
