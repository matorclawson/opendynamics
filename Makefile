.PHONY: verify check-domain

# Run only through the admitted source-gate venue. No live provider calls.
verify: check-domain

# Current increment only; MCP/SDK and Broker qualification join the final gate.
check-domain:
	PYTHONPATH=src python3 -B -m unittest discover -s tests -p 'test_*.py' -v
