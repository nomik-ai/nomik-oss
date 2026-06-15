import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Camera, Check, Mail, Shield } from 'lucide-react'
import {
  Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Form, FormControl, FormField, FormItem, FormLabel, FormMessage,
  Icon, Input,
} from '@nomik/ui'
import { Avatar, AvatarUploader } from '@nomik/ui/patterns'
import { useAuth } from '@/features/auth/hooks/useAuth'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { authApi } from '@/features/auth/api/authApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'

const schema = z.object({
  displayName: z
    .string()
    .trim()
    .min(2, 'Display name must be at least 2 characters')
    .max(50, 'Display name must be 50 characters or fewer'),
})
type ProfileFormValues = z.infer<typeof schema>

// Personal-scope profile editor — avatar + display name + read-only email/role.
// Lives under /account/* (split out of AccountPage to keep that file in the
// orchestrator role). Avatar upload flow: click "Change photo" → hidden file
// input → AvatarUploader modal crops + re-encodes to WebP → POST → server
// resizes again + stores under /avatars/<userId>.webp + returns the URL with
// a cache-bust suffix.
export function ProfileCard() {
  const { user } = useAuth()
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [pickedFile, setPickedFile] = useState<File | null>(null)
  const [cropOpen, setCropOpen] = useState(false)
  const [avatarSaving, setAvatarSaving] = useState(false)
  const [avatarError, setAvatarError] = useState('')

  const form = useForm<ProfileFormValues>({
    resolver: zodResolver(schema),
    defaultValues: { displayName: user?.display_name ?? '' },
    mode: 'onBlur',
  })

  useEffect(() => {
    if (user?.display_name) form.reset({ displayName: user.display_name })
  }, [user?.display_name, form])

  const onSave = async ({ displayName }: ProfileFormValues) => {
    setSaved(false); setError('')
    try {
      const updated = await authApi.updateProfile(displayName)
      const current = useAuthStore.getState().user
      useAuthStore.setState({ user: { ...current, ...updated } as typeof current })
      setSaved(true)
    } catch (err: unknown) {
      setError(extractApiErrorMessage(err))
    }
  }

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null
    // Reset the input value so picking the same file twice in a row still
    // fires onChange (the picker is a no-op without this).
    e.target.value = ''
    if (!f) return
    setAvatarError('')
    setPickedFile(f)
    setCropOpen(true)
  }

  const onAvatarSave = async (blob: Blob) => {
    setAvatarSaving(true); setAvatarError('')
    try {
      const updated = await authApi.uploadAvatar(blob)
      const current = useAuthStore.getState().user
      useAuthStore.setState({ user: { ...current, ...updated } as typeof current })
      setCropOpen(false)
      setPickedFile(null)
    } catch (err: unknown) {
      setAvatarError(extractApiErrorMessage(err))
    } finally {
      setAvatarSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Profile</CardTitle>
        <CardDescription>Your photo and display name.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="mb-6 flex items-center gap-4">
          <Avatar
            name={user?.display_name || user?.email || 'You'}
            size="lg"
            imageUrl={user?.avatar_url ?? null}
          />
          <div className="space-y-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={avatarSaving}
            >
              <Icon icon={Camera} className="mr-2" />
              Change photo
            </Button>
            <p className="text-muted-foreground text-xs">
              JPEG, PNG, WebP, or HEIC. We crop and resize to 256×256.
            </p>
            {avatarError && <p className="text-destructive text-xs">{avatarError}</p>}
          </div>
          {/* eslint-disable-next-line no-restricted-syntax -- hidden file picker; the @nomik/ui rule documents type="file" as the supported exception */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
            className="hidden"
            onChange={onPickFile}
          />
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSave)} className="space-y-4">
            <FormField
              control={form.control}
              name="displayName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Display name</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      onChange={(e) => { field.onChange(e); setSaved(false) }}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="flex items-center gap-3 text-sm">
              <Icon icon={Mail} className="text-muted-foreground" />
              <span className="text-muted-foreground w-24">Email</span>
              <span className="font-medium">{user?.email ?? '—'}</span>
            </div>
            <div className="flex items-center gap-3 text-sm">
              <Icon icon={Shield} className="text-muted-foreground" />
              <span className="text-muted-foreground w-24">Role</span>
              <span className="font-medium">{user?.role ?? 'user'}</span>
            </div>
            <div className="flex items-center gap-3">
              <Button type="submit" variant="default" disabled={form.formState.isSubmitting}>
                Save changes
              </Button>
              {saved && <span className="text-success text-sm flex items-center gap-1"><Icon icon={Check} />Saved</span>}
              {error && <span className="text-destructive text-sm">{error}</span>}
            </div>
          </form>
        </Form>
      </CardContent>

      <AvatarUploader
        open={cropOpen}
        onClose={() => { setCropOpen(false); setPickedFile(null) }}
        file={pickedFile}
        onSave={onAvatarSave}
        saving={avatarSaving}
      />
    </Card>
  )
}
