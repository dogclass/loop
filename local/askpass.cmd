@echo off
rem ssh calls this when it needs a password (SSH_ASKPASS). ASCII-only on purpose.
"%VPSC_NODE%" "%~dp0askpass.js" %*
