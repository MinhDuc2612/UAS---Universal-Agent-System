/**
 * UAS — Ops templates (IF-007): CI/CD adapters and container deployment for a
 * project that uses UAS. `uas ops init <kind>` writes one; an existing file is
 * never overwritten unless `force` is set.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const INSTALL =
  '# Install UAS from its own repo at a commit you trust (CI variable UAS_COMMIT, full SHA). Never `npm install -g uas`, that npm name is a different project.';
const UAS_REPO = 'https://github.com/MinhDuc2612/UAS---Universal-Agent-System.git';
/** Stops the job unless UAS_COMMIT is a full 40-character commit SHA (a tag or branch can move). */
const GUARD =
  'echo "$UAS_COMMIT" | grep -Eqx \'[0-9a-f]{40}\' || { echo "Set the CI variable UAS_COMMIT to the full commit SHA of the UAS version you trust"; exit 1; }';

export const TEMPLATES = {
  'ci-github': {
    path: '.github/workflows/uas.yml',
    content: `# UAS checks on every pull request (IF-007 CI/CD adapter).
name: uas
on: [pull_request]
permissions:
  contents: read
jobs:
  uas:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4
        with:
          node-version: 22
      ${INSTALL}
      - name: Install UAS (pinned commit)
        env:
          UAS_COMMIT: \${{ vars.UAS_COMMIT }}
        run: |
          ${GUARD}
          git init -q "$RUNNER_TEMP/uas"
          git -C "$RUNNER_TEMP/uas" fetch -q --depth 1 ${UAS_REPO} "$UAS_COMMIT"
          git -C "$RUNNER_TEMP/uas" checkout -q FETCH_HEAD
          npm ci --prefix "$RUNNER_TEMP/uas"
          npm run --prefix "$RUNNER_TEMP/uas" compile
          npm install -g "$RUNNER_TEMP/uas"
      - name: License scan (SG-021)
        run: uas license-scan
      - name: Code review (SE-010)
        if: \${{ vars.UAS_REVIEW_MODEL != '' }}
        run: uas code-review "origin/\${{ github.base_ref }}" --model "\${{ vars.UAS_REVIEW_MODEL }}"
        # Pass the model provider's key from a secret here, e.g. env: { <PROVIDER>_API_KEY: ... }
`,
  },
  'ci-gitlab': {
    path: '.gitlab-ci.uas.yml',
    content: `# UAS checks on merge requests (IF-007 CI/CD adapter).
# Add to .gitlab-ci.yml:  include: { local: .gitlab-ci.uas.yml }
uas:
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    ${INSTALL}
    - ${GUARD}
    - git init -q /tmp/uas
    - git -C /tmp/uas fetch -q --depth 1 ${UAS_REPO} "$UAS_COMMIT"
    - git -C /tmp/uas checkout -q FETCH_HEAD
    - npm ci --prefix /tmp/uas
    - npm run --prefix /tmp/uas compile
    - npm install -g /tmp/uas
    - uas license-scan
    - if [ -n "$UAS_REVIEW_MODEL" ]; then uas code-review "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" --model "$UAS_REVIEW_MODEL"; fi
`,
  },
  docker: {
    path: 'docker-compose.uas.yml',
    content: `# UAS server for this project (IF-007). Build the image from the UAS repo:
#   docker build -t uas <path-to-uas>
# Then: docker compose -f docker-compose.uas.yml up -d
services:
  uas:
    image: uas
    ports:
      - "8787:8787"
    volumes:
      - uas-home:/home/node/.uas
      - .:/work
    environment:
      UAS_PROFILE: prod
    restart: unless-stopped
volumes:
  uas-home:
`,
  },
} as const;

export type TemplateKind = keyof typeof TEMPLATES;

export function isTemplateKind(v: string): v is TemplateKind {
  return v in TEMPLATES;
}

/** Write a template into `cwd`; returns its path. Throws if it exists and `force` is false. */
export function writeTemplate(cwd: string, kind: TemplateKind, force = false): string {
  const t = TEMPLATES[kind];
  const path = join(cwd, t.path);
  if (existsSync(path) && !force) throw new Error(`${t.path} exists (use --force to replace it)`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, t.content);
  return path;
}
