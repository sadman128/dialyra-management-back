-- Dialyra Management Middleware — Exact Database Schema (No Data)
-- Generated: 2026-12-10T12:43:37.316Z
-- Usage: mysql -u root -p < backend/database/schema.sql

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

CREATE DATABASE IF NOT EXISTS `dialyra_management` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE `dialyra_management`;

-- Table: business_hour_days
DROP TABLE IF EXISTS `business_hour_days`;
CREATE TABLE `business_hour_days` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_hour_id` bigint(20) unsigned NOT NULL,
  `business_id` bigint(20) unsigned NOT NULL,
  `day_of_week` enum('Sat','Sun','Mon','Tue','Wed','Thu','Fri') NOT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bh_day` (`business_hour_id`,`day_of_week`),
  KEY `ix_bhd_lookup` (`business_id`,`day_of_week`),
  CONSTRAINT `fk_bhd_schedule` FOREIGN KEY (`business_hour_id`) REFERENCES `business_hours` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=96 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: business_hours
DROP TABLE IF EXISTS `business_hours`;
CREATE TABLE `business_hours` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `name` varchar(100) NOT NULL DEFAULT 'Calling Window',
  `start_time` time NOT NULL,
  `end_time` time NOT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `ix_bh_business` (`business_id`,`is_active`),
  CONSTRAINT `fk_bh_business` FOREIGN KEY (`business_id`) REFERENCES `business_settings` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=15 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: business_settings
DROP TABLE IF EXISTS `business_settings`;
CREATE TABLE `business_settings` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `external_business_id` bigint(20) unsigned NOT NULL,
  `user_id` bigint(20) unsigned DEFAULT NULL,
  `business_code` varchar(32) NOT NULL,
  `domain` varchar(255) DEFAULT NULL,
  `platform` varchar(32) DEFAULT 'woocommerce',
  `platform_version` varchar(20) DEFAULT '11.3.1',
  `default_country_code` varchar(10) NOT NULL DEFAULT '+880',
  `timezone` varchar(64) NOT NULL DEFAULT 'Asia/Dhaka',
  `call_enabled` tinyint(1) NOT NULL DEFAULT 1,
  `inbound_call_enabled` tinyint(1) NOT NULL DEFAULT 0,
  `instant_call` tinyint(1) NOT NULL DEFAULT 0,
  `concurrent_calls` tinyint(3) unsigned NOT NULL DEFAULT 1,
  `auto_retry` tinyint(1) NOT NULL DEFAULT 1,
  `retry_delay_mins` smallint(5) unsigned NOT NULL DEFAULT 5,
  `call_delay_mins` int(10) unsigned NOT NULL DEFAULT 0,
  `max_retry` tinyint(3) unsigned NOT NULL DEFAULT 2,
  `default_flow_id` bigint(20) unsigned NOT NULL,
  `callback_url` varchar(500) DEFAULT NULL,
  `callback_secret` varchar(255) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  `dialyra_token` varchar(255) DEFAULT NULL,
  `order_status_actions` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`order_status_actions`)),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_external_business_id` (`external_business_id`),
  UNIQUE KEY `uq_biz_code` (`business_code`)
) ENGINE=InnoDB AUTO_INCREMENT=7 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: call_concurrency
DROP TABLE IF EXISTS `call_concurrency`;
CREATE TABLE `call_concurrency` (
  `business_id` bigint(20) unsigned NOT NULL,
  `external_business_id` int(11) DEFAULT NULL,
  `active_calls` int(11) NOT NULL DEFAULT 0,
  `max_concurrent_calls` int(11) NOT NULL DEFAULT 0,
  `last_synced_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`business_id`),
  CONSTRAINT `fk_call_concurrency_business` FOREIGN KEY (`business_id`) REFERENCES `business_settings` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Table: call_history
DROP TABLE IF EXISTS `call_history`;
CREATE TABLE `call_history` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `order_id` bigint(20) unsigned NOT NULL,
  `call_session_id` varchar(100) DEFAULT NULL,
  `attempt_number` tinyint(3) unsigned NOT NULL DEFAULT 1,
  `call_status` enum('completed','no_answer','busy','failed','transferred') NOT NULL,
  `customer_response` varchar(50) NOT NULL DEFAULT 'none',
  `dtmf_key` varchar(10) DEFAULT NULL,
  `duration_seconds` int(10) unsigned NOT NULL DEFAULT 0,
  `billsec` int(10) unsigned NOT NULL DEFAULT 0,
  `cost_amount` decimal(8,2) NOT NULL DEFAULT 0.00,
  `recording_url` text DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_call_session_id` (`call_session_id`),
  KEY `ix_history_order` (`order_id`),
  KEY `ix_history_business` (`business_id`,`created_at`),
  CONSTRAINT `fk_history_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=48 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: call_queue
DROP TABLE IF EXISTS `call_queue`;
CREATE TABLE `call_queue` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `order_id` bigint(20) unsigned NOT NULL,
  `customer_phone` varchar(32) NOT NULL,
  `flow_id` bigint(20) unsigned NOT NULL,
  `call_id` varchar(128) DEFAULT NULL,
  `db_time` datetime DEFAULT NULL,
  `status` enum('queued','engaged','retry') NOT NULL DEFAULT 'queued',
  `attempt_count` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `next_attempt_at` datetime NOT NULL DEFAULT current_timestamp(),
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_queue_order` (`order_id`),
  KEY `ix_queue_fifo` (`business_id`,`status`,`next_attempt_at`,`id`),
  CONSTRAINT `fk_queue_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=61 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: dnc_list
DROP TABLE IF EXISTS `dnc_list`;
CREATE TABLE `dnc_list` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `phone` varchar(32) NOT NULL,
  `reason` varchar(255) DEFAULT 'Customer requested opt-out',
  `added_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_dnc_biz_phone` (`business_id`,`phone`),
  KEY `ix_dnc_business` (`business_id`),
  CONSTRAINT `fk_dnc_business` FOREIGN KEY (`business_id`) REFERENCES `business_settings` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=4 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: log
DROP TABLE IF EXISTS `log`;
CREATE TABLE `log` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned DEFAULT NULL,
  `type` enum('success','error','caution') NOT NULL DEFAULT 'success',
  `message` text NOT NULL,
  `context` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  `timedate` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `ix_log_biz` (`business_id`),
  KEY `ix_log_type` (`type`),
  KEY `ix_log_timedate` (`timedate`),
  CONSTRAINT `log_chk_1` CHECK (json_valid(`context`))
) ENGINE=InnoDB AUTO_INCREMENT=1893 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: order_items
DROP TABLE IF EXISTS `order_items`;
CREATE TABLE `order_items` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `order_id` bigint(20) unsigned NOT NULL,
  `product_id` bigint(20) unsigned DEFAULT NULL,
  `product_name` varchar(255) NOT NULL,
  `unit_price` decimal(12,2) NOT NULL,
  `quantity` int(10) unsigned NOT NULL DEFAULT 1,
  `subtotal` decimal(12,2) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `ix_oi_order` (`order_id`),
  KEY `fk_oi_product` (`product_id`),
  CONSTRAINT `fk_oi_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_oi_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB AUTO_INCREMENT=46 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: orders
DROP TABLE IF EXISTS `orders`;
CREATE TABLE `orders` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `external_order_id` varchar(100) NOT NULL,
  `external_order_status` varchar(64) DEFAULT NULL,
  `customer_name` varchar(255) NOT NULL,
  `customer_phone` varchar(32) NOT NULL,
  `delivery_address` text DEFAULT NULL,
  `order_total` decimal(12,2) NOT NULL DEFAULT 0.00,
  `call_status` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','no_answer','hangup','failed','dnc','call_suppressed','deleted') NOT NULL DEFAULT 'pending',
  `retry_count` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `next_retry_at` datetime DEFAULT NULL,
  `resolved_flow_id` bigint(20) unsigned NOT NULL,
  `callback_status` enum('pending','sent','failed','not_required') NOT NULL DEFAULT 'pending',
  `callback_sent_at` datetime DEFAULT NULL,
  `order_data` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_biz_ext_order` (`business_id`,`external_order_id`),
  KEY `ix_orders_lookup` (`business_id`,`call_status`,`next_retry_at`),
  CONSTRAINT `orders_chk_1` CHECK (json_valid(`order_data`))
) ENGINE=InnoDB AUTO_INCREMENT=26 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: product_flow_list
DROP TABLE IF EXISTS `product_flow_list`;
CREATE TABLE `product_flow_list` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `product_id` bigint(20) unsigned NOT NULL,
  `flow_id` bigint(20) unsigned NOT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_product_flow` (`product_id`),
  KEY `ix_pfl_biz` (`business_id`),
  CONSTRAINT `fk_pfl_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=33 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: products
DROP TABLE IF EXISTS `products`;
CREATE TABLE `products` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned NOT NULL,
  `external_product_id` varchar(100) DEFAULT NULL,
  `sku` varchar(100) DEFAULT NULL,
  `name` varchar(255) NOT NULL,
  `price` decimal(12,2) NOT NULL DEFAULT 0.00,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `updated_at` datetime NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_biz_ext_product` (`business_id`,`external_product_id`),
  KEY `ix_products_business` (`business_id`,`is_active`)
) ENGINE=InnoDB AUTO_INCREMENT=33 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Table: schema_migrations
DROP TABLE IF EXISTS `schema_migrations`;
CREATE TABLE `schema_migrations` (
  `id` varchar(128) NOT NULL,
  `applied_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;
