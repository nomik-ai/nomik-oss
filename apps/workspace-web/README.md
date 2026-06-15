# 🚀 AgentWorkspace Frontend Terminal

State-of-the-art terminal interface for AgentWorkspace sandbox sessions. Built with **React 19**, **TypeScript 6**, **Vite 8**, and **xterm.js 5** for exceptional performance and developer experience.

## ✨ Features

### 🖥️ Terminal Features
- **Real PTY Integration** - Direct WebSocket connection to sandbox containers
- **Multiple Terminal Tabs** - Manage multiple sessions simultaneously
- **Auto-Reconnection** - Smart reconnection with exponential backoff
- **Terminal Search** - Built-in search functionality
- **Copy/Paste Support** - Full clipboard integration
- **Responsive Design** - Auto-resize with window changes

### 🎨 Modern UI
- **shadcn/ui Components** - Consistent with the shared `@nomik/ui` design system
- **Dark/Light Themes** - System preference detection
- **Tailwind CSS 4** - Rust-powered styling engine
- **Lucide Icons** - Beautiful, consistent iconography
- **Loading States** - Skeleton loaders and progress indicators

### ⚡ Performance
- **WebGL Acceleration** - GPU-accelerated terminal rendering
- **Virtual Scrolling** - Handle large terminal outputs efficiently
- **Code Splitting** - Optimized bundle loading
- **React 18 Concurrent** - Improved rendering performance
- **Zustand State Management** - Lightweight, fast state updates

### 🔧 Developer Experience
- **TypeScript Strict Mode** - Full type safety
- **ESLint + Prettier** - Code quality enforcement
- **Hot Module Replacement** - Instant development feedback
- **React Query DevTools** - API debugging
- **Error Boundaries** - Graceful error handling

## 🏗️ Architecture

### 📁 Project Structure
```
src/
├── features/                    # Feature-based organization
│   ├── terminal/               # Terminal feature module
│   │   ├── components/         # Terminal UI components
│   │   ├── hooks/              # Terminal-specific hooks
│   │   ├── stores/             # Terminal state management
│   │   └── types/              # Terminal TypeScript types
│   └── sessions/               # Session management feature
│       ├── components/         # Session UI components
│       ├── api/                # Session API client
│       ├── hooks/              # Session hooks
│       ├── stores/             # Session state management
│       └── types/              # Session TypeScript types
├── shared/                     # Shared utilities and components
│   ├── components/             # Reusable UI components
│   │   ├── ui/                 # shadcn/ui component library
│   │   └── layout/             # Layout components
│   ├── api/                    # API clients and utilities
│   ├── hooks/                  # Shared hooks
│   ├── stores/                 # Global state management
│   ├── types/                  # Shared TypeScript types
│   └── utils/                  # Utility functions
├── App.tsx                     # Main application component
├── main.tsx                    # Application entry point
└── index.css                   # Global styles
```

### 🔄 State Management
- **Zustand** - Lightweight state management
- **TanStack Query** - Server state management and caching
- **Immer** - Immutable state updates
- **DevTools** - Redux DevTools integration

### 🌐 API Integration
- **REST API** - Session CRUD operations via runtime-api
- **WebSocket** - Real-time terminal streaming
- **Auto-Retry** - Automatic retry with exponential backoff
- **Error Handling** - Comprehensive error boundaries

## 🚀 Quick Start

### Prerequisites
- **Node.js 20+**
- **pnpm 10+**
- **runtime-api** running on port 3104

### Development Setup

1. **Install dependencies**
   ```bash
   cd apps/workspace-web
   pnpm install
   ```

2. **Start development server**
   ```bash
   pnpm dev
   ```

   Terminal interface will be available at: http://localhost:3105

3. **Build for production**
   ```bash
   pnpm build
   pnpm preview
   ```

### Environment Configuration

Copy `.env.example` to `.env` and configure:

```bash
# API Configuration
VITE_API_BASE_URL=http://localhost:3104
VITE_WS_BASE_URL=ws://localhost:3104

# Terminal Configuration
VITE_DEFAULT_SHELL=/bin/sh
VITE_MAX_SESSIONS=10
VITE_RECONNECT_ATTEMPTS=5

# UI Configuration
VITE_DEFAULT_THEME=dark
VITE_TERMINAL_FONT_SIZE=14
```

## 📡 Sandbox Service Integration

### REST API Endpoints
```typescript
POST   /api/sandbox/sessions           # Create session
GET    /api/sandbox/sessions           # List sessions
GET    /api/sandbox/sessions/:id       # Get session details
DELETE /api/sandbox/sessions/:id       # Terminate session
POST   /api/sandbox/sessions/:id/resize # Resize terminal
```

### WebSocket Connection
```typescript
// Terminal streaming
ws://localhost:3104/api/sandbox/sessions/{sessionId}/terminal

// Message types
type TerminalMessage = {
  type: 'input' | 'output' | 'resize' | 'ping' | 'error' | 'status'
  data?: any
  timestamp?: number
}
```

## 🎯 Usage Examples

### Create New Terminal Session
```typescript
import { useSessionStore } from '@/features/sessions/stores/sessionStore'

const { createSession } = useSessionStore()

const newSession = await createSession({
  agentId: 'agent-123',
  configuration: {
    shell: '/bin/bash',
    workingDirectory: '/workspace',
    dimensions: { cols: 120, rows: 30 }
  }
})
```

### Connect to Terminal
```typescript
import { useTerminal } from '@/features/terminal/hooks/useTerminal'

const terminal = useTerminal({
  sessionId: 'session-456',
  autoConnect: true,
  autoReconnect: true
})

// Send input to terminal
terminal.sendInput('ls -la\n')

// Resize terminal
terminal.resize({ cols: 80, rows: 24 })
```

## 🔧 Development Scripts

| Command | Description |
|---------|-------------|
| `pnpm dev` | Start development server with HMR |
| `pnpm build` | Build for production |
| `pnpm preview` | Preview production build |
| `pnpm type-check` | TypeScript type checking |
| `pnpm lint` | ESLint code linting |
| `pnpm test` | Run test suite |

## 🧪 Testing

### Unit Tests
```bash
pnpm test
```

### Component Testing
```bash
pnpm test:ui
```

### E2E Testing
```bash
pnpm test:e2e
```

## 📦 Production Deployment

### Docker Deployment
```bash
# Build production image
docker build -t workspace-web:latest .

# Run container
docker run -p 3105:80 workspace-web:latest
```

### Static Hosting
```bash
# Build static assets
pnpm build

# Deploy to Nginx/CDN
# Serve ./dist folder with proxy to runtime-api
```

### Nginx Configuration
```nginx
server {
    listen 80;
    server_name terminal.nomik.ai;

    # Serve static assets
    location / {
        root /usr/share/nginx/html;
        try_files $uri $uri/ /index.html;
    }

    # Proxy API requests
    location /api/sandbox/ {
        proxy_pass http://runtime-api:3104;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

## 🔍 Troubleshooting

### Common Issues

**WebSocket Connection Failed**
```bash
# Check if runtime-api is running
curl http://localhost:3104/health

# Check CORS configuration
# Ensure ALLOWED_ORIGINS includes terminal frontend URL
```

**Terminal Not Rendering**
```bash
# Check browser console for errors
# Verify xterm.js addons are loading
# Clear browser cache and rebuild
```

**Session Creation Failed**
```bash
# Verify API endpoint is accessible
# Check request payload format
# Review server logs for error details
```

### Debug Mode

Enable debug logging:
```bash
# Set environment variable
VITE_LOG_LEVEL=debug

# Check browser console for detailed logs
```

## 🤝 Contributing

1. **Follow TypeScript strict mode**
2. **Use existing UI components from shared library**
3. **Write comprehensive tests for new features**
4. **Follow conventional commit format**
5. **Update documentation for API changes**

## 📄 License

Part of the AgentWorkspace project. See main repository for license information.

---

**Built with ❤️ using state-of-the-art 2026 web technologies**