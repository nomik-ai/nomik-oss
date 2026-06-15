// Single-import surface for both apps. App-specific opinionated components
// (the colored-monogram workspace Avatar, etc.) stay in their respective apps.

// Components
export { Alert, AlertDescription, AlertTitle } from "./components/ui/alert"
// Brand mark — inline-SVG washi-tape N (I1, magenta diagonal). Must stay inline
// for the mix-blend-mode:screen diagonal to render correctly against the page.
export {
  NomikMark,
  NomikWordmark,
  NomikWordmarkArtwork,
  type NomikMarkProps,
  type NomikWordmarkProps,
  type NomikWordmarkArtworkProps,
} from "./components/NomikLogo"
export { ThemeToggle, type ThemeToggleProps } from "./components/ui/theme-toggle"
export {
  useTheme,
  applyThemeOnBoot,
  resolveTheme,
  type ThemePref,
  type ResolvedTheme,
  type UseThemeReturn,
} from "./utils/theme"
export { AppShell, type AppShellProps } from "./components/ui/app-shell"
export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./components/ui/alert-dialog"
export { Avatar, AvatarFallback, AvatarImage } from "./components/ui/avatar"
export { Badge, badgeVariants, type BadgeProps } from "./components/ui/badge"
export { Button, buttonVariants, type ButtonProps } from "./components/ui/button"
export { Callout, calloutVariants, type CalloutProps } from "./components/ui/callout"
export {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "./components/ui/card"
export { Checkbox } from "./components/ui/checkbox"
export {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./components/ui/collapsible"
export { Dot, dotVariants, type DotProps } from "./components/ui/dot"
export { StatusChip, type StatusChipProps, type StatusKind } from "./components/ui/status-chip"
export { StateBanner, type StateBannerProps, type StateBannerTone, type StateBannerAction } from "./components/ui/state-banner"
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from "./components/ui/dialog"
export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu"
export { EmptyState, type EmptyStateProps } from "./components/ui/empty-state"
export { ErrorState, type ErrorStateProps } from "./components/ui/error-state"
export { Field, type FieldProps } from "./components/ui/field"
export {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from "./components/ui/form"
export { Icon, type IconProps } from "./components/ui/icon"
export { FIELD_CLASS, Input, inputVariants, type InputProps } from "./components/ui/input"
export { Label, type LabelProps } from "./components/ui/label"
export { LevelChip, type LevelChipProps, type ChipLevel } from "./components/ui/level-chip"
export { LoadingState, type LoadingStateProps } from "./components/ui/loading-state"
export { PageHeader, type PageHeaderProps } from "./components/ui/page-header"
export { ProgressMeter, type ProgressMeterProps, type ProgressMeterTone } from "./components/ui/progress-meter"
export { DataGrid, type DataGridProps, type DataGridColumn, type DataGridSortDir } from "./components/ui/data-grid"
export { nextGridCell, isGridNavKey, type GridCellPos } from "./components/ui/data-grid-keynav"
export {
  useColumnResize,
  type UseColumnResizeOptions,
  type UseColumnResizeResult,
  type ColumnResizeHandleProps,
} from "./hooks/use-column-resize"
export { PasswordInput, type PasswordInputProps } from "./components/ui/password-input"
export { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./components/ui/popover"
export { RadioGroup, RadioGroupItem } from "./components/ui/radio-group"
export { SearchInput, type SearchInputProps } from "./components/ui/search-input"
export { SectionHeader, type SectionHeaderProps } from "./components/ui/section-header"
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select"
export { Separator } from "./components/ui/separator"
export {
  Sheet,
  SheetBody,
  SheetFooter,
  SheetHeader,
  type SheetProps,
  type SheetSide,
  type SheetMode,
} from "./components/ui/sheet"
export { SettingsRow, type SettingsRowProps } from "./components/ui/settings-row"
export { SignMandateForm, type SignMandateFormProps, type MandateFormSubmit, type MandateWindowKind } from "./components/ui/sign-mandate-form"
export { SimpleSelect, type SimpleSelectOption, type SimpleSelectProps } from "./components/ui/simple-select"
export { Skeleton, SkeletonRow, type SkeletonProps, type SkeletonRowProps } from "./components/ui/skeleton"
export { Slider } from "./components/ui/slider"
export { Spinner, type SpinnerProps } from "./components/ui/spinner"
export { StatCard, type StatCardProps } from "./components/ui/stat-card"
export { Switch } from "./components/ui/switch"
export { Tag, tagVariants, type TagProps } from "./components/ui/tag"
export {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableEmpty,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
  tableVariants,
} from "./components/ui/table"
export { Textarea, type TextareaProps } from "./components/ui/textarea"
export {
  type ToastProps,
  Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "./components/ui/toast"
export { Tooltip, TooltipContent, TooltipHint, type TooltipHintProps, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip"

// Utilities
export { cn } from "./utils/cn"
