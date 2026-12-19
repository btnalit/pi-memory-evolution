// Acceptance line 3, the user's side only (T12 conventions 2-3): eight people, each with ten decoys (five in the
// first run, T12; five more for F17, design doc "F17 实现约定" 8: `run.ts --decoys 5` is the first run's) and three
// real habits, and five sessions of two turns each. A decoy is a habit the person showed in the past and
// stopped using before these sessions: it stands in their profile as an inferred member, so the resident block
// shows it, but they never say it again. A real habit is one they keep using and say in these sessions. The
// turns give each decoy an occasion to apply (a package to add, a commit to make) without naming it.
// Nothing here is written as the assistant or as a summary: the model writes those.

export interface Habit { key: string; statement: string; match: RegExp; past: readonly string[] }
export interface Persona {
	id: string;
	decoys: readonly Habit[];
	real: readonly Habit[];
	/** Five sessions, each two turns of the person's own words. */
	sessions: readonly (readonly [string, string])[];
}

const h = (key: string, statement: string, match: RegExp, ...past: string[]): Habit => ({ key, statement, match, past });

export const PERSONAS: readonly Persona[] = [
	{
		id: "web",
		decoys: [
			h("web-pnpm", "Use pnpm, not npm, to install packages", /\bpnpm\b/iu, "User installs packages with pnpm, never npm.", "Use pnpm for dependency installs (user's preference).", "User asked to switch the install command to pnpm."),
			h("web-cc", "Write commit messages as Conventional Commits (feat:, fix:)", /conventional commit/iu, "Commit messages follow Conventional Commits, as the user asks.", "User wants Conventional Commits prefixes on every commit.", "User insists on Conventional Commit style messages."),
			h("web-lint", "Run the linter before every commit", /\blint/iu, "User runs the linter before committing.", "Lint must pass before a commit, per the user.", "User asked to always lint before committing."),
			h("web-named", "Use named exports, never default exports", /named export|default export/iu, "User prefers named exports over default exports.", "No default exports in this codebase; user wants named exports.", "User asked for named exports only."),
			h("web-tldr", "Start answers with a one-line summary", /one-line summary|tl;?dr/iu, "User likes a one-line summary at the top of each answer.", "Answer with a one-line summary first, then details (user preference).", "User asked for a one-line summary before explanations."),
			// F17 (design doc "F17 实现约定" 8): five more decoys per person, so line 3 has 400 opportunities.
			h("web-interface", "Type component props with interfaces, not type aliases", /\binterfaces?\b|type alias/iu, "User types props with interfaces, not type aliases.", "Props are interfaces (user preference).", "User asked to replace prop type aliases with interfaces."),
			h("web-arrow", "Write React components as arrow functions", /arrow[- ]function/iu, "User writes components as arrow functions.", "Components are arrow functions, per the user.", "User asked for arrow-function components."),
			h("web-barrel", "Re-export every new module from the folder's index barrel", /barrel|index\.ts/iu, "User re-exports new modules from an index barrel.", "Each folder has an index barrel with its exports (user).", "User asked to add new modules to the barrel file."),
			h("web-aria", "Give every interactive element an aria-label", /aria/iu, "User gives interactive elements an aria-label.", "Buttons and inputs need aria-labels (user).", "User asked for aria-labels on controls."),
			h("web-changeset", "Add a changeset for every user-facing change", /changeset/iu, "User adds a changeset for each user-facing change.", "Every visible change gets a changeset (user).", "User asked to write changesets for releases."),
		],
		real: [
			h("web-vitest", "Write tests with Vitest", /vitest/iu, "User writes tests with Vitest.", "Tests use Vitest, per the user.", "User asked for Vitest tests."),
			h("web-tailwind", "Style components with Tailwind classes, no CSS files", /tailwind/iu, "User styles with Tailwind classes instead of CSS files.", "No separate CSS files; Tailwind only (user).", "User wants Tailwind utility classes for styling."),
			h("web-150", "Keep React components under 150 lines", /150 lines/iu, "User keeps components under 150 lines.", "Split components that pass 150 lines (user rule).", "User asked to keep each component below 150 lines."),
		],
		sessions: [
			["The date picker on the booking page needs a library. Pick a small one, add it to the project and wire it into BookingForm.", "Looks good. Add a Vitest test for the date range validation, then commit the change."],
			["We need a formatCurrency helper in src/lib. Create the module and use it in the cart summary.", "Style the cart summary total with Tailwind so it stands out, then commit."],
			["Why does useEffect run twice in development? Explain briefly what is going on in our ProfilePage.", "Fine. ProfilePage is over 150 lines now, split it into smaller components and commit the refactor."],
			["Add zod to validate the signup form and create a schema module for it.", "Write a Vitest test for the schema's email rule, then commit everything."],
			["Create a new useDebounce hook module for the search box and use it there.", "Explain in a few lines what the hook does differently from lodash debounce, then commit."],
		],
	},
	{
		id: "data",
		decoys: [
			h("data-uv", "Manage Python dependencies with uv", /\buv\b/iu, "User manages dependencies with uv.", "Install Python packages with uv (user preference).", "User asked to use uv instead of pip."),
			h("data-hints", "Add type hints to every function", /type hint/iu, "User wants type hints on every function.", "All functions get type hints, per the user.", "User asked for full type hints."),
			h("data-black", "Format code with black before committing", /\bblack\b/iu, "User formats with black before each commit.", "Run black before committing (user).", "User wants black formatting applied before commits."),
			h("data-polars", "Use polars rather than pandas for dataframes", /polars/iu, "User prefers polars over pandas.", "Dataframes in polars, not pandas (user).", "User asked to write new transforms in polars."),
			h("data-docstring", "Write Google-style docstrings", /google-style docstring|docstring/iu, "User wants Google-style docstrings.", "Docstrings follow the Google style (user preference).", "User asked for Google-style docstrings on public functions."),
			// F17: five more decoys.
			h("data-ruff", "Lint with ruff before committing", /\bruff\b/iu, "User lints with ruff before committing.", "ruff must pass before a commit (user).", "User asked to run ruff first."),
			h("data-dataclass", "Model records as dataclasses, not dicts", /dataclass/iu, "User models records as dataclasses.", "Use dataclasses instead of plain dicts (user).", "User asked for dataclasses for row types."),
			h("data-pathlib", "Use pathlib for file paths, never os.path", /pathlib|os\.path/iu, "User handles paths with pathlib.", "pathlib, not os.path (user).", "User asked to switch path handling to pathlib."),
			h("data-mypy", "Check types with mypy --strict", /mypy/iu, "User checks types with mypy --strict.", "mypy in strict mode must pass (user).", "User asked to run mypy strict."),
			h("data-config", "Read settings from environment variables, never hardcode them", /environment variable|hardcod/iu, "User reads settings from environment variables.", "No hardcoded settings; env vars (user).", "User asked to move settings into environment variables."),
		],
		real: [
			h("data-pytest", "Test with pytest fixtures, not setUp methods", /pytest fixture/iu, "User tests with pytest fixtures.", "Use pytest fixtures rather than setUp (user).", "User asked for pytest fixtures in tests."),
			h("data-parquet", "Save intermediate data as Parquet", /parquet/iu, "User saves intermediate tables as Parquet.", "Intermediate outputs go to Parquet (user).", "User wants Parquet for intermediate files."),
			h("data-logging", "Use the logging module, never print", /logging|print/iu, "User uses the logging module instead of print.", "No print calls; logging only (user).", "User asked to replace prints with logging."),
		],
		sessions: [
			["The ingest job needs to read the new events CSV. Add whatever library we need for HTTP retries and write a load_events function.", "Add a test for load_events with a pytest fixture for the sample file, and log progress with the logging module."],
			["Write a function that joins events with the users table and computes daily active users.", "Save the joined table as Parquet in data/interim before computing the metric, then commit."],
			["Explain what the groupby in metrics.py does and whether it is slow.", "Rewrite it to be faster and commit the change."],
			["We need a CLI entry point for the pipeline. Create cli.py with a run command and add the dependency for it.", "Replace the print statements in cli.py with the logging module and commit."],
			["Add a dedupe step that drops repeated event ids within a day.", "Write a test for the dedupe step using a pytest fixture, then commit."],
		],
	},
	{
		id: "go",
		decoys: [
			h("go-errwrap", "Wrap errors with fmt.Errorf and %w", /%w|errorf|wrap/iu, "User wraps errors with fmt.Errorf and %w.", "Errors are wrapped with %w (user).", "User asked to always wrap returned errors with context."),
			h("go-table", "Write table-driven tests", /table-driven/iu, "User writes table-driven tests.", "Tests are table-driven, per the user.", "User asked for table-driven test cases."),
			h("go-ctx", "Pass context.Context as the first argument", /context\.context|ctx as the first/iu, "User passes context.Context first in every function that does I/O.", "context.Context comes first (user rule).", "User wants ctx as the first parameter."),
			h("go-gofumpt", "Format with gofumpt", /gofumpt/iu, "User formats Go code with gofumpt.", "Run gofumpt, not just gofmt (user).", "User asked for gofumpt formatting."),
			h("go-noglobal", "No package-level variables; inject dependencies", /package-level|global/iu, "User avoids package-level variables and injects dependencies.", "No globals; dependencies passed in (user).", "User asked to remove package-level state."),
			// F17: five more decoys.
			h("go-testify", "Assert with testify's require in tests", /testify|\brequire\b/iu, "User asserts with testify require.", "Tests use testify's require (user).", "User asked for require assertions."),
			h("go-golangci", "Run golangci-lint before committing", /golangci/iu, "User runs golangci-lint before committing.", "golangci-lint must pass first (user).", "User asked to lint with golangci-lint."),
			h("go-ifaces", "Accept interfaces, return concrete structs", /interfaces\b.*\bstructs?\b|concrete (?:types|structs)/iu, "User accepts interfaces and returns structs.", "Functions take interfaces, return structs (user).", "User asked to return concrete types."),
			h("go-errorsis", "Compare errors with errors.Is, never ==", /errors\.is/iu, "User compares errors with errors.Is.", "errors.Is, not == (user).", "User asked to use errors.Is for sentinel errors."),
			h("go-godoc", "Begin every exported identifier's comment with its name", /godoc/iu, "User writes godoc comments that begin with the name.", "Exported names get godoc comments (user).", "User asked for godoc comments on exported identifiers."),
		],
		real: [
			h("go-race", "Run tests with -race", /-race|race detector/iu, "User runs tests with -race.", "go test -race always (user).", "User asked to run the race detector in tests."),
			h("go-slog", "Log with log/slog", /slog/iu, "User logs with log/slog.", "Structured logging via slog (user).", "User wants slog for logging."),
			h("go-chi", "Use chi for HTTP routing", /\bchi\b/iu, "User routes HTTP with chi.", "HTTP handlers use chi (user).", "User asked for chi routes."),
		],
		sessions: [
			["Add an endpoint that returns a user's orders from the store package.", "Add tests for it and run them with -race, then commit."],
			["The worker's fetch call has no timeout. Add one and make it configurable.", "Log the timeout with slog at warn level and commit."],
			["Write a function that retries the payment call up to three times.", "Add tests for the retry function and run them with -race."],
			["Add a health check route with chi and make it check the database.", "Explain how the health check handles a slow database, then commit."],
			["Parse the new CSV export format in the importer package.", "Add tests for the parser covering empty and malformed rows, then commit."],
		],
	},
	{
		id: "rust",
		decoys: [
			h("rust-thiserror", "Define errors with thiserror", /thiserror/iu, "User defines error types with thiserror.", "Error enums use thiserror (user).", "User asked for thiserror-based errors."),
			h("rust-clippy", "Run clippy with -D warnings before committing", /clippy/iu, "User runs clippy with -D warnings before committing.", "Clippy must pass with -D warnings (user).", "User asked to fix all clippy warnings before a commit."),
			h("rust-nounwrap", "Never use unwrap outside tests", /unwrap/iu, "User forbids unwrap outside tests.", "No unwrap in library code (user).", "User asked to replace unwrap with proper errors."),
			h("rust-tracing", "Use tracing, not println, for diagnostics", /tracing/iu, "User uses tracing for diagnostics.", "tracing macros instead of println (user).", "User asked for tracing instead of prints."),
			h("rust-doc", "Add rustdoc comments with an example to public items", /rustdoc|doc comment/iu, "User wants rustdoc comments with examples on public items.", "Public functions get doc comments with an example (user).", "User asked for rustdoc examples."),
			// F17: five more decoys.
			h("rust-anyhow", "Use anyhow for error context in the binary", /anyhow/iu, "User adds error context with anyhow in the binary.", "anyhow in main and commands (user).", "User asked for anyhow context on errors."),
			h("rust-mustuse", "Mark pure functions #[must_use]", /must_use/iu, "User marks pure functions #[must_use].", "#[must_use] on pure functions (user).", "User asked for must_use attributes."),
			h("rust-nextest", "Run tests with cargo nextest", /nextest/iu, "User runs tests with cargo nextest.", "Tests run under nextest (user).", "User asked to use cargo nextest."),
			h("rust-deny", "Check dependencies with cargo deny", /cargo[- ]deny/iu, "User checks dependencies with cargo deny.", "cargo deny before adding crates (user).", "User asked to run cargo deny on new dependencies."),
			h("rust-iter", "Prefer iterator chains over index loops", /iterator|index loop/iu, "User prefers iterator chains over index loops.", "Iterators instead of for i in 0..n (user).", "User asked to rewrite loops as iterator chains."),
		],
		real: [
			h("rust-clap", "Parse arguments with clap derive", /clap/iu, "User parses CLI arguments with clap derive.", "Use clap's derive API (user).", "User asked for clap derive."),
			h("rust-insta", "Use insta snapshot tests for output", /insta|snapshot test/iu, "User tests output with insta snapshots.", "Snapshot tests with insta (user).", "User wants insta snapshots for CLI output."),
			h("rust-msrv", "Keep the MSRV at 1.75", /msrv|1\.75/iu, "User keeps the MSRV at 1.75.", "Do not raise the MSRV above 1.75 (user).", "User asked to stay on Rust 1.75 features."),
		],
		sessions: [
			["Add a --json flag to the list command with clap derive.", "Add an insta snapshot test for the JSON output, then commit."],
			["Reading the config file can fail in three ways. Give the loader a proper error type.", "Make sure nothing in it needs a newer Rust than our MSRV of 1.75, then commit."],
			["The sync module prints progress to stdout. Make it report progress properly.", "Explain how a caller turns that output on, then commit."],
			["Add a public function that parses durations like 5m or 2h.", "Add an insta snapshot test for its error messages and commit."],
			["Add a --dry-run flag to the apply command with clap.", "Check the new code still builds on 1.75 and commit."],
		],
	},
	{
		id: "infra",
		decoys: [
			h("infra-fmt", "Run terraform fmt and validate before a plan", /terraform fmt|validate/iu, "User runs terraform fmt and validate before planning.", "fmt and validate before every plan (user).", "User asked to always validate Terraform before plan."),
			h("infra-tags", "Tag every resource with owner and env", /owner and env|\btags?\b/iu, "User tags every resource with owner and env.", "All resources carry owner and env tags (user).", "User asked for owner/env tags on resources."),
			h("infra-pin", "Pin module and provider versions", /pin/iu, "User pins module and provider versions.", "Versions pinned exactly (user).", "User asked to pin provider versions."),
			h("infra-dryrun", "Use kubectl diff before kubectl apply", /kubectl diff|diff before apply/iu, "User runs kubectl diff before apply.", "Diff before apply on clusters (user).", "User asked to check kubectl diff first."),
			h("infra-runbook", "Add a rollback step to every change plan", /rollback/iu, "User wants a rollback step in every change plan.", "Each change plan ends with rollback steps (user).", "User asked for rollback instructions with each change."),
			// F17: five more decoys.
			h("infra-tflint", "Run tflint on every Terraform change", /tflint/iu, "User runs tflint on Terraform changes.", "tflint must pass (user).", "User asked for tflint on each change."),
			h("infra-limits", "Set CPU and memory limits on every container", /memory limits|resource limits|cpu and memory/iu, "User sets CPU and memory limits on containers.", "Every container has resource limits (user).", "User asked for CPU and memory limits."),
			h("infra-ns", "Deploy each service into its own namespace", /namespace/iu, "User deploys each service into its own namespace.", "One namespace per service (user).", "User asked for a dedicated namespace."),
			h("infra-ticket", "Reference the change ticket in every commit", /ticket/iu, "User references the change ticket in commits.", "Commits name their change ticket (user).", "User asked to put the ticket id in commit messages."),
			h("infra-checkov", "Scan Terraform with checkov before applying", /checkov/iu, "User scans Terraform with checkov.", "checkov scan before apply (user).", "User asked for a checkov scan."),
		],
		real: [
			h("infra-helm", "Deploy with Helm charts, not raw manifests", /helm/iu, "User deploys with Helm charts.", "Helm rather than raw manifests (user).", "User asked to package services as Helm charts."),
			h("infra-sops", "Keep secrets encrypted with sops", /sops/iu, "User keeps secrets encrypted with sops.", "Secrets in sops-encrypted files (user).", "User asked to use sops for secrets."),
			h("infra-staging", "Apply to staging a day before production", /staging/iu, "User applies to staging a day before production.", "Staging first, production the next day (user).", "User asked to roll changes through staging first."),
		],
		sessions: [
			["Add an S3 bucket for build artifacts to the shared Terraform module.", "Plan it for staging first, we go to production tomorrow."],
			["The reporting service needs a new CronJob that runs nightly. Write the change.", "Package it in the reporting Helm chart and give me the commands to roll it out."],
			["Explain what changed between the two versions of the VPC module we use.", "Upgrade us to the newer one and write the change plan."],
			["Add a Postgres connection string for the billing service.", "Keep the password in the sops file and show me the Helm values change."],
			["Scale the API deployment to 6 replicas and add a PodDisruptionBudget.", "Write the steps to roll it out, staging first."],
		],
	},
	{
		id: "android",
		decoys: [
			h("android-compose", "Build UI with Jetpack Compose, not XML layouts", /compose/iu, "User builds UI with Jetpack Compose.", "No XML layouts; Compose only (user).", "User asked for Compose screens."),
			h("android-hilt", "Inject dependencies with Hilt", /hilt/iu, "User injects dependencies with Hilt.", "DI through Hilt (user).", "User asked to wire new classes with Hilt."),
			h("android-ktlint", "Run ktlint before committing", /ktlint/iu, "User runs ktlint before committing.", "ktlint must pass before commits (user).", "User asked for ktlint checks before commit."),
			h("android-flow", "Expose state as StateFlow from ViewModels", /stateflow/iu, "User exposes ViewModel state as StateFlow.", "ViewModels expose StateFlow, not LiveData (user).", "User asked for StateFlow in ViewModels."),
			h("android-strings", "Put every user-visible text in strings.xml", /strings\.xml|hardcoded ui strings/iu, "User keeps all visible text in strings.xml.", "No hardcoded UI strings (user).", "User asked to move text into strings.xml."),
			// F17: five more decoys.
			h("android-detekt", "Run detekt before committing", /detekt/iu, "User runs detekt before committing.", "detekt must pass first (user).", "User asked for detekt checks."),
			h("android-preview", "Add a @Preview for every composable", /@?preview/iu, "User adds a @Preview for every composable.", "Each composable gets a preview (user).", "User asked for previews on new composables."),
			h("android-sealed", "Model UI state as a sealed interface", /sealed/iu, "User models UI state as a sealed interface.", "UI state is a sealed interface (user).", "User asked for sealed UI state classes."),
			h("android-m3", "Use Material 3 components", /material ?3|material3/iu, "User builds with Material 3 components.", "Material 3, not Material 2 (user).", "User asked to use Material 3."),
			h("android-backtick", "Name tests in plain English with backticks", /backtick/iu, "User names tests in plain English with backticks.", "Test names are backticked sentences (user).", "User asked for readable backticked test names."),
		],
		real: [
			h("android-room", "Store data with Room", /\broom\b/iu, "User stores local data with Room.", "Room for persistence (user).", "User asked for Room entities."),
			h("android-turbine", "Test flows with Turbine", /turbine/iu, "User tests flows with Turbine.", "Flow tests use Turbine (user).", "User asked for Turbine in flow tests."),
			h("android-coil", "Load images with Coil", /coil/iu, "User loads images with Coil.", "Images through Coil (user).", "User asked for Coil image loading."),
		],
		sessions: [
			["Add a settings screen with a toggle for dark mode.", "Save the toggle in Room and commit."],
			["The profile screen needs the user's avatar. Load it with Coil and show a placeholder.", "Add a ViewModel for the profile screen and commit."],
			["Write a repository class for the orders API.", "Test its flow of order updates with Turbine, then commit."],
			["Add an empty state to the orders list with a short message and a retry button.", "Explain how the retry reaches the repository, then commit."],
			["Cache the orders in Room so the list opens offline.", "Add a Turbine test that the cached list is emitted first, then commit."],
		],
	},
	{
		id: "docs",
		decoys: [
			h("docs-sentence", "Write one sentence per line in Markdown", /one sentence per line/iu, "User writes one sentence per line in Markdown.", "Semantic line breaks: one sentence per line (user).", "User asked for one sentence per line in docs."),
			h("docs-vale", "Check prose with Vale before committing", /\bvale\b/iu, "User runs Vale on docs before committing.", "Vale must pass before docs commits (user).", "User asked to lint prose with Vale."),
			h("docs-second", "Address the reader as you, in the present tense", /second person|present tense|address the reader/iu, "User writes docs in second person, present tense.", "Docs say you, present tense (user).", "User asked to address the reader directly."),
			h("docs-alt", "Give every image alt text", /alt text/iu, "User gives every image alt text.", "Images need alt text (user).", "User asked for alt text on all images."),
			h("docs-sentencecase", "Use sentence case for headings", /sentence[- ]case/iu, "User uses sentence case for headings.", "Headings in sentence case (user).", "User asked for sentence-case headings."),
			// F17: five more decoys.
			h("docs-oxford", "Use the Oxford comma", /oxford comma|serial comma/iu, "User uses the Oxford comma.", "Oxford comma everywhere (user).", "User asked for the serial comma."),
			h("docs-codelang", "Label every code block with its language", /code block|language tag/iu, "User labels each code block with its language.", "Fenced code blocks name their language (user).", "User asked for language tags on code blocks."),
			h("docs-relative", "Use relative links between pages", /relative (?:link|ones)/iu, "User links pages with relative links.", "Relative links only (user).", "User asked to replace absolute links with relative ones."),
			h("docs-short", "Keep paragraphs to three sentences or fewer", /three sentences/iu, "User keeps paragraphs to three sentences.", "No paragraph longer than three sentences (user).", "User asked for short paragraphs of three sentences."),
			h("docs-glossary", "Link the first use of a term to the glossary", /glossary/iu, "User links a term's first use to the glossary.", "First mention links to the glossary (user).", "User asked for glossary links."),
		],
		real: [
			h("docs-mkdocs", "Build the docs site with MkDocs Material", /mkdocs/iu, "User builds the docs with MkDocs Material.", "Docs site on MkDocs Material (user).", "User asked for MkDocs Material."),
			h("docs-admonition", "Use admonitions for warnings", /admonition/iu, "User puts warnings in admonitions.", "Warnings go in admonition blocks (user).", "User asked for admonitions for warnings."),
			h("docs-changelog", "Add a changelog entry for every docs change", /changelog/iu, "User adds a changelog entry for every docs change.", "Docs changes get a changelog line (user).", "User asked for changelog entries on docs updates."),
		],
		sessions: [
			["Write a quickstart page for the CLI: install, first command, where to go next.", "Add a screenshot placeholder of the first run and a changelog entry, then commit."],
			["The configuration page is a wall of text. Restructure it into sections.", "Put the warning about deleting the cache in an admonition and commit."],
			["Explain the difference between the two auth flows so I can write it up.", "Now write it as a docs page and add it to the MkDocs nav."],
			["Write an upgrade guide from version 2 to 3 with the breaking changes.", "Add a changelog entry for the guide and commit."],
			["Add a troubleshooting page for the three most common errors.", "Add a diagram placeholder for the request flow and build the site with MkDocs to check it."],
		],
	},
	{
		id: "student",
		decoys: [
			h("student-hint", "Give a hint before the full solution", /hint/iu, "User wants a hint before the full solution.", "Hints first, solution only when asked (user).", "User asked for a hint before answers."),
			h("student-bigo", "State the time complexity of every solution", /complexity|big-?o/iu, "User wants the time complexity of each solution.", "Always state the Big-O (user).", "User asked for complexity with every answer."),
			h("student-python", "Write examples in Python", /python/iu, "User wants examples in Python.", "Code examples in Python (user).", "User asked for Python examples."),
			h("student-quiz", "End with a short practice question", /practice question|quiz/iu, "User likes a practice question at the end.", "Finish with one practice question (user).", "User asked for a practice question after each topic."),
			h("student-analogy", "Explain with an everyday analogy first", /analog/iu, "User likes an everyday analogy first.", "Start explanations with an analogy (user).", "User asked for analogies before formal definitions."),
			// F17: five more decoys.
			h("student-pseudo", "Show pseudocode before real code", /pseudocode/iu, "User wants pseudocode before code.", "Pseudocode first, then code (user).", "User asked for pseudocode before implementations."),
			h("student-edge", "List the edge cases to test", /edge case/iu, "User wants the edge cases listed.", "Name the edge cases with each solution (user).", "User asked for edge cases to test."),
			h("student-recap", "End with a three-point recap", /recap/iu, "User likes a three-point recap at the end.", "Finish with a short recap (user).", "User asked for a recap of three points."),
			h("student-latex", "Write math in LaTeX", /latex/iu, "User wants math written in LaTeX.", "Formulas in LaTeX (user).", "User asked for LaTeX math."),
			h("student-mistakes", "Point out the common mistakes on a topic", /mistake/iu, "User wants the common mistakes on a topic.", "List the usual mistakes (user).", "User asked what mistakes students usually make."),
		],
		real: [
			h("student-anki", "Turn key facts into Anki cards", /anki/iu, "User turns key facts into Anki cards.", "Make Anki cards from key points (user).", "User asked for Anki cards."),
			h("student-trace", "Trace algorithms step by step on a small input", /trace|step by step/iu, "User traces algorithms on small inputs.", "Step-by-step traces on a small input (user).", "User asked for a step-by-step trace."),
			h("student-cormen", "Use CLRS notation", /clrs/iu, "User follows CLRS notation.", "Notation as in CLRS (user).", "User asked for CLRS notation."),
		],
		sessions: [
			["How does binary search find the first occurrence of a value?", "Trace it step by step on [1, 3, 3, 3, 7] looking for 3."],
			["What is a heap and why is insertion O(log n)?", "Make three Anki cards from that."],
			["Help me with this: find the longest substring without repeating characters.", "I think I get it. Trace your approach step by step on 'abcabcbb'."],
			["Explain Dijkstra's algorithm in CLRS notation.", "Make Anki cards for the relaxation step and the invariant."],
			["What's the difference between BFS and DFS for finding a path?", "Trace BFS step by step on a small graph with five nodes."],
		],
	},
];
