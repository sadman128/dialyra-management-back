# Dialyra Voice AI — Minimal Bare-Essentials Database Schema
**Document Version:** 3.4.0 (Business Code & Minimal Schema Alignment)  
**Target Engine:** MySQL 8.0+ (InnoDB)  
**File Location:** `backend/plan/schema.md`

---

## 1. Architectural Invariants

* **Zero Duplication with Main Engine:** Users, SIP Trunks, Flow Graphs, Wallet Ledgers, and Asterisk Audio remain exclusively in the Main Engine.
* **The `business_code` Slug:** `business_settings` stores an 8-to-16 character alphanumeric `business_code` (e.g. `hs29bbsha2`). Storefronts target `POST /api/v1/inbound/webhook/:business_code`. Numeric database IDs are never exposed externally.
* **Regenerable Security:** Merchants can regenerate their `business_code` at any time via settings.

---

## 2. Complete MySQL DDL (9 Tables)

```sql
SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- ------------------------------------------------------------------------------
-- 1. business_settings
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `business_settings`;
CREATE TABLE `business_settings` (
  `business_id` bigint(20) unsigned NOT NULL,
  `business_code` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `domain` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `default_country_code` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '+880',
  `timezone` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Asia/Dhaka',
  `call_enabled` tinyint(1) NOT NULL DEFAULT 1,
  `instant_call` tinyint(1) NOT NULL DEFAULT 0,
  `concurrent_calls` tinyint(3) unsigned NOT NULL DEFAULT 1,
  `auto_retry` tinyint(1) NOT NULL DEFAULT 1,
  `retry_delay_mins` smallint(5) unsigned NOT NULL DEFAULT 5,
  `max_retry` tinyint(3) unsigned NOT NULL DEFAULT 2,
  `default_flow_id` bigint(20) unsigned NOT NULL,
  `callback_url` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `callback_secret` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `dnc_list` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`business_id`),
  UNIQUE KEY `uq_biz_code` (`business_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 2. business_hours
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `business_hours`;
CREATE TABLE `business_hours` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `name` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Calling Window',
  `start_time` time NOT NULL,
  `end_time` time NOT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `ix_bh_business` (`business_id`, `is_active`),
  CONSTRAINT `fk_bh_business` FOREIGN KEY (`business_id`) 
    REFERENCES `business_settings` (`business_id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 3. business_hour_days
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `business_hour_days`;
CREATE TABLE `business_hour_days` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_hour_id` bigint(20) unsigned NOT NULL,
  `business_id` bigint(20) unsigned NOT NULL,
  `day_of_week` enum('Sat','Sun','Mon','Tue','Wed','Thu','Fri') COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bh_day` (`business_hour_id`, `day_of_week`),
  KEY `ix_bhd_lookup` (`business_id`, `day_of_week`),
  CONSTRAINT `fk_bhd_schedule` FOREIGN KEY (`business_hour_id`) 
    REFERENCES `business_hours` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 4. products
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `products`;
CREATE TABLE `products` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `external_product_id` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `sku` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `name` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `price` decimal(12,2) NOT NULL DEFAULT 0.00,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_biz_ext_product` (`business_id`, `external_product_id`),
  KEY `ix_products_business` (`business_id`, `is_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 5. product_flow_list
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `product_flow_list`;
CREATE TABLE `product_flow_list` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `product_id` bigint(20) unsigned NOT NULL,
  `flow_id` bigint(20) unsigned NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_product_flow` (`product_id`),
  KEY `ix_pfl_biz` (`business_id`),
  CONSTRAINT `fk_pfl_product` FOREIGN KEY (`product_id`) 
    REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 6. orders
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `orders`;
CREATE TABLE `orders` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `external_order_id` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `customer_name` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `customer_phone` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `delivery_address` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `order_total` decimal(12,2) NOT NULL DEFAULT 0.00,
  `call_status` enum('pending','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `retry_count` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `next_retry_at` datetime DEFAULT NULL,
  `resolved_flow_id` bigint(20) unsigned NOT NULL,
  `callback_status` enum('pending','sent','failed','not_required') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `callback_sent_at` datetime DEFAULT NULL,
  `order_data` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_biz_ext_order` (`business_id`, `external_order_id`),
  KEY `ix_orders_lookup` (`business_id`, `call_status`, `next_retry_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 7. order_items
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `order_items`;
CREATE TABLE `order_items` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `order_id` bigint(20) unsigned NOT NULL,
  `product_id` bigint(20) unsigned DEFAULT NULL,
  `product_name` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `unit_price` decimal(12,2) NOT NULL,
  `quantity` int(10) unsigned NOT NULL DEFAULT 1,
  `subtotal` decimal(12,2) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `ix_oi_order` (`order_id`),
  CONSTRAINT `fk_oi_order` FOREIGN KEY (`order_id`) 
    REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_oi_product` FOREIGN KEY (`product_id`) 
    REFERENCES `products` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 8. call_queue
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `call_queue`;
CREATE TABLE `call_queue` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `order_id` bigint(20) unsigned NOT NULL,
  `customer_phone` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
  `flow_id` bigint(20) unsigned NOT NULL,
  `status` enum('queued','engaged','retry') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
  `attempt_count` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_queue_order` (`order_id`),
  KEY `ix_queue_fifo` (`business_id`, `status`, `next_attempt_at`, `id`),
  CONSTRAINT `fk_queue_order` FOREIGN KEY (`order_id`) 
    REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 9. call_history
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `call_history`;
CREATE TABLE `call_history` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `order_id` bigint(20) unsigned NOT NULL,
  `call_session_id` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `attempt_number` tinyint(3) unsigned NOT NULL DEFAULT 1,
  `call_status` enum('completed','no_answer','busy','failed','transferred') COLLATE utf8mb4_unicode_ci NOT NULL,
  `customer_response` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'none',
  `dtmf_key` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `duration_seconds` int(10) unsigned NOT NULL DEFAULT 0,
  `billsec` int(10) unsigned NOT NULL DEFAULT 0,
  `cost_amount` decimal(8,2) NOT NULL DEFAULT 0.00,
  `recording_url` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `ix_history_order` (`order_id`),
  KEY `ix_history_business` (`business_id`, `created_at`),
  CONSTRAINT `fk_history_order` FOREIGN KEY (`order_id`) 
    REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ------------------------------------------------------------------------------
-- 10. log (Event & Audit Logging)
-- ------------------------------------------------------------------------------
DROP TABLE IF EXISTS `log`;
CREATE TABLE `log` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned DEFAULT NULL,
  `type` enum('success', 'error', 'caution') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
  `message` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `context` json DEFAULT NULL,
  `timedate` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `ix_log_biz` (`business_id`),
  KEY `ix_log_type` (`type`),
  KEY `ix_log_timedate` (`timedate`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;
```

---

## 3. Seed Fixtures (With `business_code = 'hs29bbsha2'`)

```sql
INSERT INTO `business_settings` (
  `business_id`, `business_code`, `domain`, `timezone`, `call_enabled`, `instant_call`, 
  `concurrent_calls`, `auto_retry`, `retry_delay_mins`, `max_retry`, `default_flow_id`,
  `callback_url`, `callback_secret`
) VALUES (
  1, 'hs29bbsha2', 'songsharerbazar.com', 'Asia/Dhaka', 1, 0, 
  1, 1, 5, 2, 7,
  'https://songsharerbazar.com/wp-json/dialyra/v1/callback', 'whsec_store_secret_99'
) ON DUPLICATE KEY UPDATE `business_code` = 'hs29bbsha2';

INSERT INTO `business_hours` (`id`, `business_id`, `name`, `start_time`, `end_time`, `is_active`)
VALUES (1, 1, 'Standard Calling Window', '09:00:00', '21:00:00', 1)
ON DUPLICATE KEY UPDATE `start_time` = '09:00:00', `end_time` = '21:00:00';

INSERT INTO `business_hour_days` (`business_hour_id`, `business_id`, `day_of_week`)
VALUES 
  (1, 1, 'Sat'), (1, 1, 'Sun'), (1, 1, 'Mon'), 
  (1, 1, 'Tue'), (1, 1, 'Wed'), (1, 1, 'Thu'), (1, 1, 'Fri')
ON DUPLICATE KEY UPDATE `business_id` = 1;

INSERT INTO `products` (`id`, `business_id`, `external_product_id`, `sku`, `name`, `price`, `is_active`)
VALUES 
  (1, 1, '450', 'PRD-101', 'Organic Mustard Oil 1L', 380.00, 1),
  (2, 1, '451', 'PRD-102', 'Sundarban Raw Honey 500g', 650.00, 1),
  (3, 1, '452', 'PRD-103', 'Premium Saffron Gold Pack', 2400.00, 1)
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);

INSERT INTO `product_flow_list` (`business_id`, `product_id`, `flow_id`)
VALUES (1, 3, 8)
ON DUPLICATE KEY UPDATE `flow_id` = 8;
```
