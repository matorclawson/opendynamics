PYTHON ?= .venv/bin/python

.PHONY: setup verify check-domain check-receipts
setup:
	uv venv --python 3.12.13 .venv
	uv pip install --python $(PYTHON) --require-hashes --only-binary :all: --link-mode=copy --default-index https://pypi.org/simple -r requirements.lock

# Full gate includes the real SDK ClientSession/ASGI/Core-adapter workflow.
# No provider calls or listening service are used.
verify:
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_*.py' -v
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests/receipt_bundle -p 'test_*.py' -v

check-domain:
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests -p 'test_core.py' -v

# Receipt library components only. Controlled real-PG A1-A8 product qualification,
# structured CLI, protected publication and restore remain unfinished.
check-receipts:
	PYTHONPATH=src $(PYTHON) -B -m unittest discover -s tests/receipt_bundle -p 'test_*.py' -v
