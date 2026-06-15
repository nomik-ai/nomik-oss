"use client"

import * as React from "react"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./select"
import { cn } from "../../utils/cn"

// Easy-mode wrapper for the common case: a flat list of {value,label} options.
// Use this instead of native <select> everywhere — native selects render the
// browser's OS panel (unstyled, ignores design tokens) and break the T5
// look at every state-tint surface. For grouped options or rich item content,
// drop down to the full Select / SelectTrigger / SelectContent / SelectItem API.
export type SimpleSelectOption = { value: string; label: React.ReactNode; disabled?: boolean }

export interface SimpleSelectProps {
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  options: SimpleSelectOption[]
  placeholder?: string
  disabled?: boolean
  id?: string
  name?: string
  /** Override the trigger className (e.g. `h-8 px-2 text-xs` for compact forms). */
  className?: string
  /** ARIA label for triggers that don't have a visible <Label>. */
  "aria-label"?: string
}

export function SimpleSelect({
  value,
  defaultValue,
  onValueChange,
  options,
  placeholder,
  disabled,
  id,
  name,
  className,
  "aria-label": ariaLabel,
}: SimpleSelectProps) {
  return (
    <Select value={value} defaultValue={defaultValue} onValueChange={onValueChange} disabled={disabled} name={name}>
      <SelectTrigger id={id} aria-label={ariaLabel} className={cn(className)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options
          // Radix forbids an empty-string item value (it's reserved for clearing the
          // selection / showing the placeholder) and THROWS if one is passed. Drop any
          // empty-value option defensively so a caller's "Loading…"/"None" placeholder
          // row degrades to the trigger's `placeholder` instead of crashing the tree.
          .filter((opt) => opt.value !== "")
          .map((opt) => (
            <SelectItem key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  )
}
