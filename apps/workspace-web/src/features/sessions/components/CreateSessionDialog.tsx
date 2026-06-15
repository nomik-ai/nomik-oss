import { log } from '@/shared/lib/logger'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Terminal, Settings } from 'lucide-react'
import { Button, Icon, LoadingState, Spinner, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@nomik/ui'
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@nomik/ui'
import { Badge, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@nomik/ui'
import { Separator } from '@nomik/ui'
import { useSessionStore } from '../stores/sessionStore'
import { useSandboxOptions } from '@/shared/hooks/useSandboxes'
import type { CreateSessionRequest } from '@/shared/types/session'
import { DEFAULT_SESSION_CONFIG } from '@/shared/types/session'
import {
  useFleetRoster, getPersonaForAgent, getModelForAgent,
  MODEL_OPTIONS, MODEL_AUTO, DEFAULT_MODEL,
} from '../agentCatalog'

// Form validation schema
const createSessionSchema = z.object({
  agentId: z.string().min(1, 'Agent ID is required'), // Now required for multi-agent support
  sandboxId: z.string().min(1, 'Sandbox is required'),
  shell: z.enum(['/bin/bash', '/root/.local/bin/claude'], {
    required_error: 'Please select a shell',
  }),
  model: z.string().optional(), // '' = Auto (per-agent default)
  workingDirectory: z.string().min(1, 'Working directory is required'),
  cols: z.number().min(20, 'Minimum 20 columns').max(500, 'Maximum 500 columns'),
  rows: z.number().min(10, 'Minimum 10 rows').max(100, 'Maximum 100 rows'),
  environment: z.string().optional()
})

type CreateSessionFormData = z.infer<typeof createSessionSchema>

interface CreateSessionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSessionCreated?: (sessionId: string) => void
}

export const CreateSessionDialog = ({
  open,
  onOpenChange,
  onSessionCreated
}: CreateSessionDialogProps) => {
  const [isCreating, setIsCreating] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [advancedMode, setAdvancedMode] = useState(false)
  const [showAgentInput, setShowAgentInput] = useState(false)
  const [showSandboxInput, setShowSandboxInput] = useState(false)

  // Session store
  const { createSession } = useSessionStore()

  // Data fetching hooks
  const sandboxOptions = useSandboxOptions()
  // WS7 — the workspace's fleet from agents-api (replaces the deleted JSON).
  const fleet = useFleetRoster()

  // Form setup
  const form = useForm<CreateSessionFormData>({
    resolver: zodResolver(createSessionSchema),
    defaultValues: {
      agentId: import.meta.env.VITE_DEFAULT_AGENT_ID || '11111111-1111-1111-1111-111111111111',
      sandboxId: '__create_new__', // Always create fresh sandbox with AI runtime image
      shell: DEFAULT_SESSION_CONFIG.shell as CreateSessionFormData['shell'],
      model: MODEL_AUTO, // Auto → per-agent default
      workingDirectory: DEFAULT_SESSION_CONFIG.workingDirectory,
      cols: DEFAULT_SESSION_CONFIG.dimensions.cols,
      rows: DEFAULT_SESSION_CONFIG.dimensions.rows,
      environment: Object.entries(DEFAULT_SESSION_CONFIG.environment)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    }
  })

  // Parse environment variables from textarea
  const parseEnvironment = (envString: string): Record<string, string> => {
    const env: Record<string, string> = {}

    if (envString.trim()) {
      envString.split('\n').forEach(line => {
        const trimmed = line.trim()
        if (trimmed && trimmed.includes('=')) {
          const [key, ...valueParts] = trimmed.split('=')
          if (key) {
            env[key.trim()] = valueParts.join('=').trim()
          }
        }
      })
    }

    // Merge with defaults
    return {
      ...DEFAULT_SESSION_CONFIG.environment,
      ...env
    }
  }

  // Handle form submission
  const onSubmit = async (data: CreateSessionFormData) => {
    setIsCreating(true)
    setSubmitError(null)

    try {
      log.debug('🚀 Creating new terminal session...', data)

      // Don't modify special sandbox values - let sessionStore handle them
      const agentId = data.agentId || import.meta.env.VITE_DEFAULT_AGENT_ID || 'agent-001'
      const persona = getPersonaForAgent(fleet, agentId) as { name?: string } | undefined
      const request: CreateSessionRequest = {
        agentId,
        name: persona?.name, // auto-derived from the agent's persona (no manual input)
        sandboxId: data.sandboxId || '__create_new__', // Let sessionStore handle sandbox creation
        autonomous: true, // collaborating agents are autonomous by default
        persona: persona as Record<string, unknown> | undefined, // overwrite workspace/.memory/persona.json from the roster row
        model: (data.model && data.model !== MODEL_AUTO) ? data.model : getModelForAgent(fleet, agentId, DEFAULT_MODEL), // explicit pick, else the agent's default
        configuration: {
          shell: data.shell,
          workingDirectory: data.workingDirectory,
          environment: parseEnvironment(data.environment || ''),
          dimensions: {
            cols: data.cols,
            rows: data.rows
          }
        }
      }

      const session = await createSession(request)

      log.debug('✅ Terminal session created:', session.sessionId)

      // Notify parent component
      onSessionCreated?.(session.sessionId)

      // Close dialog
      onOpenChange(false)

      // Reset form
      form.reset()
      setAdvancedMode(false)
      setShowAgentInput(false)
      setShowSandboxInput(false)

    } catch (error) {
      log.error('❌ Failed to create terminal session:', error)
      setSubmitError(extractApiErrorMessage(error))
    } finally {
      setIsCreating(false)
    }
  }

  // Handle dialog close
  const handleClose = () => {
    if (!isCreating) {
      onOpenChange(false)
      form.reset()
      setAdvancedMode(false)
      setShowAgentInput(false)
      setShowSandboxInput(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon icon={Terminal} size="md" />
            Create Terminal Session
          </DialogTitle>
          <DialogDescription>
            Create a new isolated terminal session with custom configuration.
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            {/* Agent Selection */}
            <FormField
              control={form.control}
              name="agentId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Agent ID</FormLabel>
                  {fleet.isLoading && <LoadingState label="Loading agents…" />}
                  {fleet.isError && (
                    <StateBanner tone="error" title="Couldn't load agents" body="Failed to load the agent roster. Try reopening this dialog." />
                  )}
                  {!fleet.isLoading && !fleet.isError && (
                    !showAgentInput ? (
                      <Select
                        onValueChange={(value) => {
                          if (value === '__custom__') {
                            setShowAgentInput(true)
                            field.onChange('')
                          } else {
                            field.onChange(value)
                          }
                        }}
                        defaultValue={field.value}
                        disabled={isCreating}
                      >
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select an agent" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          {fleet.agents.map((entry) => {
                            const persona = entry.persona as { name?: string; role?: string } | null
                            const badge = persona?.name ?? entry.name
                            const role = persona?.role ?? entry.role ?? entry.type
                            return (
                              <SelectItem key={entry.id} value={entry.id}>
                                <div className="flex items-center gap-2">
                                  <Badge variant="default" className="text-xs">{badge}</Badge>
                                  <span className="text-sm">{role}</span>
                                </div>
                              </SelectItem>
                            )
                          })}
                          <Separator className="my-1" />
                          <SelectItem value="__custom__">
                            <div className="flex items-center gap-2">
                              <Icon icon={Terminal} size="xs" />
                              <span className="text-sm font-medium">Enter Custom Agent ID...</span>
                            </div>
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    ) : (
                      <div className="flex gap-2">
                        <FormControl>
                          <Input
                            placeholder="Enter custom agent UUID (e.g., 55555555-5555-5555-5555-555555555555)"
                            {...field}
                            disabled={isCreating}
                          />
                        </FormControl>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setShowAgentInput(false)
                            field.onChange('11111111-1111-1111-1111-111111111111') // Reset to default
                          }}
                          disabled={isCreating}
                        >
                          Back
                        </Button>
                      </div>
                    )
                  )}
                  <FormDescription>
                    {showAgentInput
                      ? "Enter a valid UUID for the agent (format: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)"
                      : "Select a predefined agent or create a custom one. Each agent maintains its own memory and context."
                    }
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Sandbox Selection */}
            <FormField
              control={form.control}
              name="sandboxId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Sandbox Environment</FormLabel>
                  {!showSandboxInput ? (
                    <Select
                      onValueChange={(value) => {
                        if (value === '__create_new__') {
                          setShowSandboxInput(true)
                          field.onChange('')
                        } else {
                          field.onChange(value)
                        }
                      }}
                      defaultValue={field.value}
                      disabled={isCreating}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Select sandbox environment" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {sandboxOptions.options.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <div className="flex flex-col items-start w-full">
                              <span>{option.label}</span>
                              {option.description && (
                                <span className="text-xs text-muted-foreground mt-1">
                                  {option.description}
                                </span>
                              )}
                            </div>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="flex gap-2">
                      <FormControl>
                        <Input
                          placeholder="Enter specific sandbox ID"
                          {...field}
                          disabled={isCreating}
                        />
                      </FormControl>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowSandboxInput(false)}
                        disabled={isCreating}
                      >
                        Back
                      </Button>
                    </div>
                  )}
                  <FormDescription>
                    {showSandboxInput
                      ? "Enter a specific sandbox ID to use"
                      : "Choose how to handle the sandbox environment"
                    }
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Shell Selection - Moved out of advanced mode */}
            <FormField
              control={form.control}
              name="shell"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Session Type</FormLabel>
                  <Select
                    onValueChange={field.onChange}
                    defaultValue={field.value}
                    disabled={isCreating}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select session type" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="/root/.local/bin/claude">
                        <div className="flex items-center gap-3">
                          <Badge variant="secondary" className="text-xs">Claude</Badge>
                          <div>
                            <span className="font-medium">Claude Code Agent</span>
                            <span className="text-xs text-muted-foreground block">
                              Anthropic's AI with MCP messaging support
                            </span>
                          </div>
                        </div>
                      </SelectItem>
                      <SelectItem value="/bin/bash">
                        <div className="flex items-center gap-3">
                          <Badge variant="outline" className="text-xs">Bash</Badge>
                          <div>
                            <span className="font-medium">Standard Terminal</span>
                            <span className="text-xs text-muted-foreground block">
                              Traditional bash shell for manual operations
                            </span>
                          </div>
                        </div>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <FormDescription>
                    Choose Claude for AI agents with inter-agent communication, or bash for manual terminal access
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Model Selection — applies to BOTH the interactive CLI and the autonomous worker */}
            <FormField
              control={form.control}
              name="model"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Model</FormLabel>
                  <Select
                    onValueChange={field.onChange}
                    defaultValue={field.value}
                    disabled={isCreating}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select a model" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {MODEL_OPTIONS.map((m) => (
                        <SelectItem key={m.value || 'auto'} value={m.value}>
                          <div className="flex items-center gap-3">
                            <Badge variant="outline" className="text-xs">{m.label}</Badge>
                            <span className="text-xs text-muted-foreground">{m.hint}</span>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormDescription>
                    Pick by cost/capability. "Auto" uses the selected agent's recommended model.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Advanced Configuration Toggle */}
            <div className="flex items-center justify-between">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setAdvancedMode(!advancedMode)}
                className="p-0 h-auto font-normal text-sm"
              >
                <Icon icon={Settings} size="sm" className="mr-2" />
                {advancedMode ? 'Hide' : 'Show'} Advanced Configuration
              </Button>
              {advancedMode && (
                <Badge variant="secondary" className="text-xs">
                  Advanced
                </Badge>
              )}
            </div>

            {/* Advanced Configuration */}
            {advancedMode && (
              <>
                <Separator />

                {/* Working Directory */}
                <FormField
                  control={form.control}
                  name="workingDirectory"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Working Directory</FormLabel>
                      <FormControl>
                        <Input
                          placeholder="/workspace"
                          {...field}
                          disabled={isCreating}
                        />
                      </FormControl>
                      <FormDescription>
                        Initial directory for the terminal session
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Terminal Dimensions */}
                <div className="grid grid-cols-2 gap-4">
                  <FormField
                    control={form.control}
                    name="cols"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Columns</FormLabel>
                        <FormControl>
                          <Input
                            type="number"
                            min={20}
                            max={500}
                            {...field}
                            onChange={(e) => field.onChange(parseInt(e.target.value) || 0)}
                            disabled={isCreating}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="rows"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Rows</FormLabel>
                        <FormControl>
                          <Input
                            type="number"
                            min={10}
                            max={100}
                            {...field}
                            onChange={(e) => field.onChange(parseInt(e.target.value) || 0)}
                            disabled={isCreating}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                {/* Environment Variables */}
                <FormField
                  control={form.control}
                  name="environment"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Environment Variables</FormLabel>
                      <FormControl>
                        <Textarea
                          placeholder="TERM=xterm-256color
PATH=/usr/local/bin:/usr/bin:/bin
NODE_ENV=development"
                          rows={4}
                          {...field}
                          disabled={isCreating}
                        />
                      </FormControl>
                      <FormDescription>
                        One environment variable per line (KEY=value)
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </>
            )}

            {submitError && (
              <StateBanner tone="error" title="Couldn't create session" body={submitError} />
            )}

            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                disabled={isCreating}
              >
                Cancel
              </Button>
              <Button type="submit" variant="default" disabled={isCreating || fleet.isLoading || fleet.isError}>
                {isCreating ? (
                  <>
                    <Spinner size="sm" className="mr-2" />
                    Creating...
                  </>
                ) : (
                  <>
                    <Icon icon={Terminal} size="sm" className="mr-2" />
                    Create Session
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}