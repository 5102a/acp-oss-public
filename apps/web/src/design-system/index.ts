/**
 * ACP design system "唱片": React components over the ds-* classes in components.css and the tokens in tokens.css.
 * Spec: docs/design-system/acp-design-system.md. Load tokens.css and components.css once (main.tsx does).
 * `className` on these components is for layout only; appearance changes through `variant`, `size` and `tone`.
 */
export { cx } from "./cx.ts";
export { STATE_LABELS, StateGlyph, InfoGlyph, WarnGlyph, LockGlyph, type StateTone } from "./glyphs.tsx";
export { Button, IconButton, type ButtonProps, type ButtonVariant, type ButtonSize, type IconButtonProps, type IconButtonVariant } from "./Button.tsx";
export { StatusChip, ToggleTag, type StatusChipProps, type ToggleTagProps, type ChipTone } from "./Chip.tsx";
export { Tabs, type TabsProps, type TabItem } from "./Tabs.tsx";
export { Steps, type StepsProps, type StepItem } from "./Steps.tsx";
export { Card, ContentCard, type ContentCardProps, type CardProps, type CardVariant, type CardElement } from "./Card.tsx";
export { Page, PageHeader, Section, Tally, TallyRow, Paper, PaperRows, HumanOnly, type PageHeaderProps, type SectionProps, type TallyProps, type TallyTone } from "./Layout.tsx";
export { Field, Input, Textarea, Select, Checkbox, Radio, RadioGroup, Switch, type FieldProps, type InputProps, type TextareaProps, type SelectProps, type ChoiceProps } from "./Form.tsx";
export { Drawer, DrawerSection, Dialog, DetailDisclosure, ConfirmProvider, useConfirm, type DrawerProps, type DialogProps, type ConfirmOptions, type ConfirmFn } from "./Overlays.tsx";
export { Alert, Disc, EmptyState, Loading, Skeleton, ToneGlyph, type AlertProps, type AlertTone, type DiscProps, type DiscState, type EmptyStateProps, type LoadingProps, type SkeletonProps } from "./Feedback.tsx";
export { ToastProvider, DesignSystemProvider, useToast, TOAST_DURATION_MS, TOAST_MAX, type ToastApi, type ToastOptions } from "./Toast.tsx";
export { Table, Th, Td, type TableProps } from "./Table.tsx";
export { Menu, type MenuProps, type MenuItemDef } from "./Menu.tsx";
export { Tooltip, type TooltipProps } from "./Tooltip.tsx";
export { Groove, MediaFrame, Turntable, grooveSummary, type GrooveProps, type GrooveStage, type GrooveState, type MediaFrameProps, type MediaFrameVariant, type TurntableProps } from "./Media.tsx";
export { MediaInfoLine, type MediaInfoLineProps } from "./MediaInfo.tsx";
export { CopyText, type CopyTextProps } from "./CopyText.tsx";
export { Rail, RailGroup, RailItem, type RailProps, type RailItemProps } from "./Rail.tsx";
export { PipelineView, PipelineJobs, JobGlyph, jobDuration, pipelineTally, defaultPipelineStage, type PipelineViewProps, type PipelineJobsProps, type PipelineViewStage, type PipelineStageState } from "./PipelineView.tsx";

export { AudioPlayer, VideoPlayer, mediaTime, type AudioPlayerProps, type VideoPlayerProps } from "./MediaPlayer.tsx";
export { Pagination, usePagedItems, useListPage } from './Pagination.tsx';
export { ListDisplayMenu, useListPreferences } from './ListPreferences.tsx';
export { ScoreMeter } from './ScoreMeter.tsx';

export { SKINS, DEFAULT_SKIN, SkinMenu, useSkin, type Skin, type AppearanceMode } from "./Skin.tsx";

export { StatusIllustration } from "./StatusIllustration.tsx";

export { Stack, Inline, Toolbar, FormGrid, CardGrid, CardFooter, FormSection, DescriptionList, ActionBar, type FormSectionProps, type DescriptionListProps, type ActionBarProps } from "./Composition.tsx";
export { Timeline, TimelineTrack, TimelineRange, TimelineRuler, timelineRange, type TimelineProps, type TimelineRangeProps, type TimelineTick } from "./Timeline.tsx";

export { QuickSelect, type QuickSelectProps } from "./QuickSelect.tsx";
export { FormPopover, type FormPopoverProps } from "./FormPopover.tsx";
