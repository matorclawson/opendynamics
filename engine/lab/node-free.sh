#!/bin/sh
# Linux x86_64 test adapter, used only as OD_NATIVE_BIN by the external driver.
set -eu
test "$#" = 1 && test "$1" = server
test "$OD_TEST_NATIVE" = 1
test -f "$OPENDYNAMICS_DATA/.native-fixture"
test -x "${OD_TEST_BINARY:?}"
exec /usr/bin/bwrap --die-with-parent --unshare-pid --clearenv \
 --ro-bind /lib64/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2 \
 --ro-bind /lib/x86_64-linux-gnu/libgcc_s.so.1 /lib/x86_64-linux-gnu/libgcc_s.so.1 \
 --ro-bind /lib/x86_64-linux-gnu/libm.so.6 /lib/x86_64-linux-gnu/libm.so.6 \
 --ro-bind /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libc.so.6 \
 --ro-bind "$OD_TEST_BINARY" /opendynamics --dev /dev --tmpfs /tmp \
 --bind "$OPENDYNAMICS_DATA" /fixture --chdir /fixture \
 --setenv PATH /empty --setenv OPENDYNAMICS_DATA /fixture --setenv OD_TEST_NATIVE 1 \
 --setenv OPENDYNAMICS_PORT "$OPENDYNAMICS_PORT" \
 --setenv OPENDYNAMICS_PREVIEW_PORT "$OPENDYNAMICS_PREVIEW_PORT" \
 --setenv OD_TEST_RECOVERY_CRASH "${OD_TEST_RECOVERY_CRASH:-}" \
 /opendynamics server
