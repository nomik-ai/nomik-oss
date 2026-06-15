#!/bin/bash

# Setup Shared Workspace for AgentWorkspace
# This script creates and configures the shared workspace directory structure

set -e

WORKSPACE_BASE="/Users/uto/agent-workspace-shared"

echo "======================================"
echo "AgentWorkspace Shared Workspace Setup"
echo "======================================"

# Function to create directory with proper permissions
create_dir() {
    local dir=$1
    local perms=${2:-755}
    mkdir -p "$dir"
    chmod "$perms" "$dir"
    echo "✅ Created: $dir"
}

# Create main directory structure
echo ""
echo "📁 Creating directory structure..."

create_dir "$WORKSPACE_BASE"
create_dir "$WORKSPACE_BASE/agents"
create_dir "$WORKSPACE_BASE/shared"
create_dir "$WORKSPACE_BASE/sandboxes" 777
create_dir "$WORKSPACE_BASE/system"

# Create shared subdirectories
create_dir "$WORKSPACE_BASE/shared/tools"
create_dir "$WORKSPACE_BASE/shared/tools/claude"
create_dir "$WORKSPACE_BASE/shared/tools/gemini"
create_dir "$WORKSPACE_BASE/shared/tools/openai"
create_dir "$WORKSPACE_BASE/shared/tools/common"
create_dir "$WORKSPACE_BASE/shared/datasets"
create_dir "$WORKSPACE_BASE/shared/models"
create_dir "$WORKSPACE_BASE/shared/libraries"

# Create system subdirectories
create_dir "$WORKSPACE_BASE/system/bin"
create_dir "$WORKSPACE_BASE/system/etc"
create_dir "$WORKSPACE_BASE/system/logs" 777

# Create a test agent workspace
TEST_AGENT_ID="test-agent-$(uuidgen | tr '[:upper:]' '[:lower:]' | head -c 8)"
create_dir "$WORKSPACE_BASE/agents/$TEST_AGENT_ID/workspace"
create_dir "$WORKSPACE_BASE/agents/$TEST_AGENT_ID/.config"
create_dir "$WORKSPACE_BASE/agents/$TEST_AGENT_ID/.cache"
create_dir "$WORKSPACE_BASE/agents/$TEST_AGENT_ID/.local"

echo ""
echo "📝 Creating documentation..."

# Create documentation
cat > "$WORKSPACE_BASE/README.md" << 'EOF'
# Agent Workspace Shared Directory

This directory contains shared resources for all AgentWorkspace sandbox containers.

## Directory Structure

- **agents/** - Per-agent persistent storage
- **shared/** - Shared resources (tools, datasets, models)
- **sandboxes/** - Temporary sandbox workspaces
- **system/** - System-level configurations and logs

## Usage

This directory is automatically mounted into Docker containers by the sandbox service.

## Permissions

- agents/: 755 (agent-specific)
- shared/: 755 (read-only in containers)
- sandboxes/: 777 (temporary, auto-cleaned)
- system/: 755 (system use)
EOF

# Create environment file
cat > "$WORKSPACE_BASE/.env" << EOF
# Shared Workspace Configuration
WORKSPACE_BASE=$WORKSPACE_BASE
TEST_AGENT_ID=$TEST_AGENT_ID
CREATED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF

echo ""
echo "✅ Setup complete!"
echo ""
echo "📊 Summary:"
echo "  Base Path: $WORKSPACE_BASE"
echo "  Test Agent: $TEST_AGENT_ID"
echo "  Total Directories: $(find $WORKSPACE_BASE -type d | wc -l)"
echo ""
echo "Next steps:"
echo "  1. Run install-shared-tools.sh to install CLI tools"
echo "  2. Update Docker service configuration"
echo "  3. Restart sandbox service"