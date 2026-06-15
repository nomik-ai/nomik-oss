import { log } from '@/shared/lib/logger'
import { Component, ErrorInfo, ReactNode } from 'react'
import { AlertTriangle, RefreshCw, Home } from 'lucide-react'
import { Button, Card, CardContent, CardHeader, CardTitle, Collapsible, CollapsibleContent, CollapsibleTrigger, Icon } from '@nomik/ui'

interface ErrorBoundaryState {
  hasError: boolean
  error?: Error
  errorInfo?: ErrorInfo
}

interface ErrorBoundaryProps {
  children: ReactNode
  fallback?: ReactNode
  fallbackRender?: (error: Error, reset: () => void) => ReactNode
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      error
    }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    log.error('🚨 Error caught by ErrorBoundary:', error)
    log.error('📍 Error info:', errorInfo)

    this.setState({
      hasError: true,
      error,
      errorInfo
    })

    // You could send this error to a logging service here
    // Example: logErrorToService(error, errorInfo)
  }

  handleReset = () => {
    this.setState({ hasError: false, error: undefined, errorInfo: undefined })
  }

  handleReload = () => {
    window.location.reload()
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallbackRender && this.state.error) {
        return this.props.fallbackRender(this.state.error, this.handleReset)
      }
      if (this.props.fallback) {
        return this.props.fallback
      }

      // Default error UI
      return (
        <div className="min-h-screen bg-background flex items-center justify-center p-4">
          <Card className="w-full max-w-lg">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-destructive">
                <Icon icon={AlertTriangle} size="md" />
                Application Error
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="text-sm text-muted-foreground">
                <p className="mb-2">
                  Something went wrong in the terminal application. This error has been logged.
                </p>
                {this.state.error && (
                  <Collapsible className="mt-4">
                    <CollapsibleTrigger className="text-destructive font-medium hover:text-destructive">
                      Error Details
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="mt-2 p-3 bg-muted rounded-md text-xs font-mono">
                        <div className="text-destructive font-medium mb-2">
                          {this.state.error.name}: {this.state.error.message}
                        </div>
                        {this.state.error.stack && (
                          <pre className="whitespace-pre-wrap text-muted-foreground">
                            {this.state.error.stack}
                          </pre>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>

              <div className="flex gap-2 pt-4">
                <Button onClick={this.handleReset} variant="outline" className="flex-1">
                  <Icon icon={RefreshCw} size="sm" className="mr-2" />
                  Try Again
                </Button>
                <Button onClick={this.handleReload} className="flex-1">
                  <Icon icon={Home} size="sm" className="mr-2" />
                  Reload Page
                </Button>
              </div>

              {import.meta.env.DEV && (
                <div className="pt-4 border-t text-xs text-muted-foreground">
                  💡 Development mode: Check the browser console for more details
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )
    }

    return this.props.children
  }
}