# Zeoerp developer entry points. Never load .env files into make.
.DEFAULT_GOAL := help
SHELL := /bin/sh
PYTHON ?= .venv/bin/python
BOOTSTRAP_PYTHON ?= python3
UV ?= uv
PYTHON_VERSION := 3.12.13
UV_VERSION := 0.12.2
export PYTHONDONTWRITEBYTECODE := 1
export GIT_NO_LAZY_FETCH := 1

.PHONY: help help-all doctor hooks setup verify format-check lint typecheck test check-domain build run release clean

help: ## Start here: five everyday commands and the execution boundary
	@printf '%s\n' 'Zeoerp: channel-neutral Python ERP core and synthetic MCP examples.' \
	  'Start with these five commands:' \
	  '  make doctor       Read-only prerequisite and pre-push hook checks' \
	  '  make setup        Install pinned Python and hashed dependencies on an admitted build host' \
	  '  make hooks        Install the lightweight main-push guard (preserves existing hooks)' \
	  '  make verify       Format, lint, static types and the complete synthetic test suite' \
	  '  make run          Run the in-process synthetic MCP demo; no live providers' \
	  'Use make help-all for every target; see docs/DEVELOPMENT.md.' \
	  'Build/install/test/gates run on the admitted Linux build host, never the Mac mini.' \
	  'Help, doctor, editing and the lightweight hook are safe local entry points.'

help-all: ## List every documented public target
	@awk 'BEGIN { FS = ":.*## " } /^[a-zA-Z0-9_-]+:.*## / { printf "  %-18s %s\n", $$1, $$2 }' Makefile

doctor: ## Diagnose pinned tools, lock packages, network and hooks without changes
	@$(BOOTSTRAP_PYTHON) -B scripts/dev.py doctor --python "$(PYTHON)" --uv "$(UV)"

hooks: ## Install a pre-push guard rejecting main; refuse to overwrite another hook
	@$(BOOTSTRAP_PYTHON) -B scripts/dev.py hooks

setup: ## Create Python 3.12.13 venv and install runtime plus hashed development locks
	@test "$$($(UV) --version | cut -d' ' -f2)" = "$(UV_VERSION)" || { echo 'FIX uv: use the documented 0.12.2 toolchain'; exit 1; }
	$(UV) venv --python $(PYTHON_VERSION) .venv
	$(UV) pip install --python $(PYTHON) --require-hashes --only-binary :all: --link-mode=copy --default-index https://pypi.org/simple -r requirements.lock -r requirements-dev.lock

# Recipe calls keep gate phases ordered even under make -j.
verify: ## Full ordered gate: format, lint, static types, all synthetic tests
	$(MAKE) format-check
	$(MAKE) lint
	$(MAKE) typecheck
	$(MAKE) test

format-check: ## Check tracked whitespace and Python indentation without rewriting files
	$(BOOTSTRAP_PYTHON) -B scripts/dev.py format-check

lint: ## Ruff 0.14.6 fatal syntax/control-flow/undefined-name checks
	$(PYTHON) -B -m ruff check --select E9,F63,F7,F82 src tests examples scripts contracts/v1

typecheck: ## Mypy 1.18.2 checks typed source and developer tools without writing caches
	PYTHONPATH=src $(PYTHON) -B -m mypy --python-version 3.12 --ignore-missing-imports --follow-imports=silent --cache-dir=/dev/null src scripts

test: check-receipts check-contracts ## Complete synthetic suite, including receipts, contracts and SDK roundtrips
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_*.py' -v

check-domain: ## Focused domain tests; this does not replace make verify
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_core.py' -v

build: ## Compile Python into isolated .build caches; not a release or deployment
	PYTHONPYCACHEPREFIX=.build/pycache $(PYTHON) -m compileall -q src

run: ## Run all seven MCP tools with in-memory data and synthetic approval
	PYTHONPATH=src $(PYTHON) -B examples/mcp_demo.py

release: ## Explain the reviewed release boundary; fail rather than publish implicitly
	@printf '%s\n' 'HELD: no approved ERP release publisher/installer exists on main.' 'Use branch -> PR -> two independent readers -> Architect signature -> merger.' 'No tag, upload, provider call or deployment was performed.'
	@exit 1

clean: ## Remove only generated .build; preserve venvs, databases and evidence
	$(BOOTSTRAP_PYTHON) -B scripts/dev.py clean

.PHONY: check-receipts
check-receipts: ## Receipt library component tests
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests/receipt_bundle -p 'test_*.py' -v

.PHONY: check-contracts
check-contracts: ## Run the versioned ZeoERP conformance cases
	PYTHONPATH=src $(PYTHON) -B contracts/v1/run.py

LINUX_ARTIFACT ?= dist/zeoerp-linux-arm64.tar.gz
LINUX_SHA256 ?=
export ZEOERP_LINUX_ARTIFACT = $(LINUX_ARTIFACT)
export ZEOERP_LINUX_SHA256 = $(LINUX_SHA256)

.PHONY: build-linux-arm64 install-linux uninstall-linux smoke-linux-arm64
build-linux-arm64:
	bash scripts/linux/build-arm64.sh

install-linux:
	bash scripts/linux/manage-arm64.sh install

uninstall-linux:
	bash scripts/linux/manage-arm64.sh uninstall

smoke-linux-arm64:
	bash scripts/linux/smoke-arm64.sh

DISPOSABLE_ARM_SMOKE ?=
export ZEOERP_DISPOSABLE_ARM_SMOKE = $(DISPOSABLE_ARM_SMOKE)

.PHONY: smoke-systemd-linux-arm64
smoke-systemd-linux-arm64:
	bash scripts/linux/smoke-systemd-arm64.sh
