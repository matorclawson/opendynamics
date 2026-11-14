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
