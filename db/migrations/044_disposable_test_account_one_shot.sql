-- One-shot disposable account expiry. Keep the legacy cron routine unchanged
-- until the Auth webhook and delayed delivery have been verified on both branches.
CREATE FUNCTION app_private.purge_disposable_test_account_once(p_user uuid)
RETURNS SETOF uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,app_private AS $fn$
DECLARE test_id uuid;
BEGIN
  IF p_user IS NULL THEN RAISE EXCEPTION 'Missing cleanup target'; END IF;
  -- Serialize with the legacy cleanup during the transition.
  PERFORM pg_advisory_xact_lock(721415,15);
  SELECT id INTO test_id FROM neon_auth."user"
    WHERE id=p_user AND lower(email)='test@test.com' FOR UPDATE;
  IF FOUND THEN
    IF EXISTS(SELECT 1 FROM neon_auth."user"
      WHERE id=test_id AND "createdAt">now()-interval '15 minutes') THEN
      RAISE EXCEPTION 'Disposable account has not expired';
    END IF;
    INSERT INTO app_private.disposable_test_photo_cleanup(user_id)
      VALUES(test_id) ON CONFLICT DO NOTHING;
    DELETE FROM app_private.site_feedback WHERE user_id=test_id;
    DELETE FROM app_private.promo_card_events WHERE actor_id=test_id;
    DELETE FROM neon_auth."user" WHERE id=test_id AND lower(email)='test@test.com';
    IF NOT FOUND THEN RAISE EXCEPTION 'Test account changed during cleanup'; END IF;
    DELETE FROM neon_auth.verification
      WHERE lower(identifier) IN ('test@test.com','email-verification:test@test.com','forget-password:test@test.com','password-reset:test@test.com','sign-in:test@test.com')
      OR identifier=test_id::text OR value=test_id::text;
    DELETE FROM app_private.previously_registered_emails WHERE lower(email)='test@test.com';
  END IF;
  -- A duplicate job can finish only its own UUID's pending private-media sweep;
  -- no replacement account or unrelated pending UUID is ever selected.
  RETURN QUERY SELECT q.user_id FROM app_private.disposable_test_photo_cleanup q
    WHERE q.user_id=p_user
      AND NOT EXISTS(SELECT 1 FROM neon_auth."user" WHERE id=p_user);
END
$fn$;
REVOKE ALL ON FUNCTION app_private.purge_disposable_test_account_once(uuid) FROM PUBLIC,ogcupid_member_api;
GRANT EXECUTE ON FUNCTION app_private.purge_disposable_test_account_once(uuid) TO ogcupid_delete_api;
