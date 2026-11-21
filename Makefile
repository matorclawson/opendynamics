PYTHON ?= .venv/bin/python

.PHONY: setup verify check-domain
setup:
	uv venv --python 3.12.13 .venv
	uv pip install --python $(PYTHON) --require-hashes --only-binary :all: --link-mode=copy --default-index https://pypi.org/simple -r requirements.lock

# Full gate includes the real SDK ClientSession/ASGI/Core-adapter workflow.
# No provider calls or listening service are used.
verify:
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_*.py' -v

check-domain:
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_core.py' -v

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
