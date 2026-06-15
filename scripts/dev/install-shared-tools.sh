#!/bin/bash

# Install Shared CLI Tools for AgentWorkspace
# This script installs CLI tools in the shared workspace

set -e

TOOLS_DIR="/Users/uto/agent-workspace-shared/shared/tools"

echo "========================================"
echo "Installing Shared CLI Tools"
echo "========================================"

# Create tools directories
echo ""
echo "📁 Creating tool directories..."
mkdir -p "$TOOLS_DIR"/{claude,gemini,openai,common}

# Install Node.js global packages in common directory
echo ""
echo "📦 Installing common Node.js tools..."
cd "$TOOLS_DIR/common"
if [ ! -f package.json ]; then
    npm init -y
fi
npm install --save \
    axios \
    dotenv \
    yargs \
    commander \
    chalk \
    inquirer \
    ora

# Create Python virtual environment
echo ""
echo "🐍 Setting up Python environment..."
if [ ! -d "$TOOLS_DIR/python-env" ]; then
    python3 -m venv "$TOOLS_DIR/python-env"
fi

# Activate and install Python packages
source "$TOOLS_DIR/python-env/bin/activate"
pip install --upgrade pip
pip install \
    openai \
    google-generativeai \
    langchain \
    requests \
    numpy \
    pandas \
    matplotlib

# Create wrapper scripts
echo ""
echo "📝 Creating wrapper scripts..."

# Claude wrapper
cat > "$TOOLS_DIR/claude/claude" << 'EOF'
#!/bin/bash
# Claude CLI wrapper for shared workspace
export NODE_PATH="/workspace/tools/common/node_modules"
claude "$@"
EOF
chmod +x "$TOOLS_DIR/claude/claude"

# Python wrapper
cat > "$TOOLS_DIR/common/python" << 'EOF'
#!/bin/bash
# Python wrapper for shared workspace
/workspace/tools/python-env/bin/python "$@"
EOF
chmod +x "$TOOLS_DIR/common/python"

# Pip wrapper
cat > "$TOOLS_DIR/common/pip" << 'EOF'
#!/bin/bash
# Pip wrapper for shared workspace
/workspace/tools/python-env/bin/pip "$@"
EOF
chmod +x "$TOOLS_DIR/common/pip"

echo ""
echo "✅ Shared tools installation complete!"
echo ""
echo "📊 Summary:"
echo "  Tools Directory: $TOOLS_DIR"
echo "  Python Packages: $(pip list | wc -l) packages"
echo "  Node Modules: $(ls $TOOLS_DIR/common/node_modules 2>/dev/null | wc -l) modules"
echo ""
echo "Next steps:"
echo "  1. Restart sandbox service to use shared tools"
echo "  2. Create new sandbox to test shared workspace"