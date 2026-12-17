-- 0035: Drop the unused legacy `auth_rate_limits` table left over from the historical
-- pre-unification `0033_saas_security_and_lifecycle.sql` migration on production.
-- Rate limiting is now backed by `rate_limit_buckets` (0034).

DROP INDEX IF EXISTS idx_auth_rate_limits_window;
DROP TABLE IF EXISTS auth_rate_limits;
