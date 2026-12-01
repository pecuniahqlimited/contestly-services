-- Host-written templates (ADR 0020, row 2b): a new version of the party template config in the new shape, with no
-- templates (production starts empty; the team writes them in the console, the dev seed adds samples). The prize
-- rules carry over as they are. Earlier versions keep their old shape: no party can be made from them now.
INSERT INTO "party_template_configs" ("version", "config")
SELECT c."version" + 1, jsonb_build_object('templates', '[]'::jsonb, 'rules', c."config"->'rules')
FROM "party_template_configs" c
ORDER BY c."version" DESC
LIMIT 1;
