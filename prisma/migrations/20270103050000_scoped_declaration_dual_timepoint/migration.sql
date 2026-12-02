BEGIN;

-- A scoped pricing schedule can start or end while the writer waits for the
-- configuration lock, so a declaration that was current when the quote was
-- evaluated may no longer be the winner when it is issued. Recheck the selected
-- version at both quoted_at and the post-lock checked_at.
CREATE OR REPLACE FUNCTION "marketplace_require_current_scoped_declaration"(
  version_id TEXT, input JSONB, declaration JSONB, quoted_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  formats TEXT[]; descriptor JSONB; checked_at TIMESTAMPTZ; selection_at TIMESTAMPTZ; fence_count INTEGER;
  active_count INTEGER; standard_count INTEGER; automatic_count INTEGER; code_count INTEGER; selected_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  formats := "marketplace_validate_scoped_pricing_declaration"(version_id, input, declaration, quoted_at);
  PERFORM "format" FROM "PricingScopeFence" WHERE "format" = ANY(formats) ORDER BY "format" COLLATE "C" FOR SHARE;
  GET DIAGNOSTICS fence_count = ROW_COUNT;
  IF fence_count <> cardinality(formats) THEN RAISE EXCEPTION 'Scoped pricing declaration fences are missing'; END IF;
  PERFORM s."profileId" FROM "PricingScopeState" s WHERE s."format" = ANY(formats)
    ORDER BY s."profileId" COLLATE "C", s."format" COLLATE "C" FOR SHARE OF s;
  -- RepeatableRead row-lock serialization errors propagate; advisory waits alone
  -- cannot certify a restored or obsolete snapshot. Clock is sampled after waits.
  checked_at := clock_timestamp();
  FOR descriptor IN SELECT value FROM jsonb_array_elements(declaration->'selections') LOOP
    IF NOT EXISTS (SELECT 1 FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      WHERE s."profileId" = descriptor->>'profileId' AND s."format" = descriptor->>'format'
        AND s."eventId" = descriptor->>'eventId' AND e."action" = 'ACTIVATE'
        AND to_jsonb(e."generation") = descriptor->'generation' AND e."versionId" = version_id) THEN
      RAISE EXCEPTION 'Scoped pricing declaration generation changed';
    END IF;
    -- The declaration must win both when it was evaluated and when it is
    -- issued. A schedule can start or end while the writer waits for locks.
    FOR selection_at IN SELECT unnest(ARRAY[quoted_at, checked_at]) LOOP
      SELECT count(*), count(*) FILTER (WHERE v."kind" = 'STANDARD'),
        count(*) FILTER (WHERE v."kind" = 'AUTOMATIC' AND v."startsAt" <= selection_at AND selection_at < v."endsAt"),
        count(*) FILTER (WHERE v."kind" = 'CODE' AND v."code" = input->>'code'
          AND (v."startsAt" IS NULL OR v."startsAt" <= selection_at) AND (v."endsAt" IS NULL OR selection_at < v."endsAt"))
        INTO active_count, standard_count, automatic_count, code_count
        FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
        JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
        WHERE s."format" = descriptor->>'format' AND e."action" = 'ACTIVATE';
      IF active_count > 1000 OR standard_count <> 1 OR automatic_count > 1 OR code_count > 1 THEN
        RAISE EXCEPTION 'Scoped pricing declaration selection is inconsistent';
      END IF;
      SELECT v."id" INTO selected_id FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
        JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
        WHERE s."format" = descriptor->>'format' AND e."action" = 'ACTIVATE'
          AND (v."startsAt" IS NULL OR v."startsAt" <= selection_at) AND (v."endsAt" IS NULL OR selection_at < v."endsAt")
          AND ((input->>'code' IS NOT NULL AND v."kind" = 'CODE' AND v."code" = input->>'code')
            OR (input->>'code' IS NULL AND v."kind" IN ('STANDARD', 'AUTOMATIC')))
        ORDER BY CASE WHEN v."kind" = 'AUTOMATIC' THEN 0 ELSE 1 END, v."id" COLLATE "C" LIMIT 1;
      IF selected_id IS DISTINCT FROM version_id THEN RAISE EXCEPTION 'Scoped pricing declaration selected composite changed'; END IF;
    END LOOP;
  END LOOP;
END;
$$;

COMMIT;
