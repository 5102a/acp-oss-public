import {
  ArrowDownToLine, ArrowDownWideNarrow, ArrowLeft, ArrowRight, AtSign, AudioLines, Bold,
  Box, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleAlert, CircleHelp, CircleX,
  Clapperboard, Cloud, Copy, Crosshair, Download, Expand, ExternalLink, Eye, EyeOff,
  FileText, Film, Filter, FolderOpen, FolderPlus, Grip, History, Image,
  ImagePlus, Italic, Layers, LayoutGrid, Link2, List, ListOrdered, Maximize2,
  MessageCircle, Minimize2, Monitor, MoreHorizontal, MoveDiagonal2, Music2, PawPrint, Pencil, Play, Pause, Scissors, Magnet, LockKeyhole, LockKeyholeOpen, SkipBack, SkipForward, Plus, Redo2,
  RotateCcw, RotateCw, Scan, Search, Send, Settings2,
  SlidersHorizontal, Slash, Sparkles, Strikethrough, Tag, Trash2, Type,
  Underline, Undo2, Upload, UserRound, Video, Workflow, Wrench, X,
  type LucideIcon, type LucideProps,
} from "lucide-react";

const icons = {
  arrowDownToLine: ArrowDownToLine, arrowLeft: ArrowLeft, arrowRight: ArrowRight, sort: ArrowDownWideNarrow,
  atSign: AtSign, audio: AudioLines, bold: Bold, box: Box, check: Check,
  chevronDown: ChevronDown, chevronLeft: ChevronLeft, chevronRight: ChevronRight,
  chevronUp: ChevronUp, circleAlert: CircleAlert, circleX: CircleX,
  clapperboard: Clapperboard, cloud: Cloud, copy: Copy, help: CircleHelp,
  crosshair: Crosshair, download: Download, expand: Expand, externalLink: ExternalLink, eye: Eye,
  eyeOff: EyeOff, fileText: FileText, film: Film, filter: Filter, folderOpen: FolderOpen,
  folderPlus: FolderPlus, grip: Grip, history: History, image: Image,
  imagePlus: ImagePlus, italic: Italic, layers: Layers, layoutGrid: LayoutGrid, link: Link2,
  list: List, listOrdered: ListOrdered, maximize: Maximize2,
  message: MessageCircle, minimize: Minimize2, monitor: Monitor, more: MoreHorizontal, resize: MoveDiagonal2, music: Music2, pencil: Pencil,
  pawPrint: PawPrint, play: Play, pause: Pause, scissors: Scissors, magnet: Magnet, lock: LockKeyhole, unlock: LockKeyholeOpen, skipBack: SkipBack, skipForward: SkipForward, plus: Plus, redo: Redo2, rotateCcw: RotateCcw,
  rotateCw: RotateCw, scan: Scan, search: Search, send: Send,
  settings: Settings2, sliders: SlidersHorizontal, slash: Slash, sparkles: Sparkles,
  strikethrough: Strikethrough, tag: Tag, trash: Trash2, type: Type,
  underline: Underline, undo: Undo2, upload: Upload, user: UserRound,
  video: Video, workflow: Workflow, wrench: Wrench, x: X,
} satisfies Record<string, LucideIcon>;

export type UiIconName = keyof typeof icons;
export const UI_ICON_NAMES = Object.freeze(Object.keys(icons) as UiIconName[]);

export function UiIcon({ name, size = 18, strokeWidth = 1.75, ...props }: Omit<LucideProps, "ref"> & { name: UiIconName }): JSX.Element {
  const Component = icons[name];
  return <Component size={size} strokeWidth={strokeWidth} aria-hidden="true" {...props} />;
}
