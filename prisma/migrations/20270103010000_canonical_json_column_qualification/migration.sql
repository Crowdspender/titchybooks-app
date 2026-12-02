BEGIN;

CREATE OR REPLACE FUNCTION "marketplace_canonical_json"(value JSONB) RETURNS TEXT LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result TEXT;
BEGIN
  IF jsonb_typeof(value) = 'array' THEN
    SELECT '[' || coalesce(string_agg("marketplace_canonical_json"(element), ',' ORDER BY ordinal), '') || ']'
      INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS items(element, ordinal);
  ELSIF jsonb_typeof(value) = 'object' THEN
    SELECT '{' || coalesce(string_agg(to_json(entries.key)::text || ':' || "marketplace_canonical_json"(entries.value), ',' ORDER BY entries.key), '') || '}'
      INTO result FROM jsonb_each(value) AS entries(key, value);
  ELSE result := value::text;
  END IF;
  RETURN result;
END;
$$;

COMMIT;
