#!/bin/bash

# Terminal cleanup wrapper for Claude CLI
# This script ensures proper terminal cleanup when Claude CLI exits

# Save the current terminal state
tput smcup 2>/dev/null || true

# Function to cleanup on exit
cleanup() {
    # Restore terminal state
    tput rmcup 2>/dev/null || true
    # Clear screen
    clear
    # Reset terminal
    tput reset 2>/dev/null || true
    # Ensure proper cursor position
    echo -en "\033[H"
}

# Set trap for cleanup on exit
trap cleanup EXIT INT TERM

# Run the command passed as arguments
"$@"

# Explicit cleanup after command exits
cleanup