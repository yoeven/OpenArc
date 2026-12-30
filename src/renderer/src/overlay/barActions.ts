import {
  AppWindowMac,
  Camera,
  FoldVertical,
  Languages,
  Monitor,
  Route,
  ShieldCheck,
  Volume2,
  Archive,
  ArrowLeft,
  ArrowLeftToLine,
  ArrowRight,
  ArrowRightToLine,
  ArrowUpLeft,
  Book,
  BookOpen,
  Braces,
  ChevronRight,
  CircleArrowDown,
  CircleArrowLeft,
  CirclePlus,
  CircleX,
  ClipboardList,
  Columns2,
  Compass,
  Copy,
  CopyPlus,
  CornerRightDown,
  Crosshair,
  Download,
  File,
  FolderClosed,
  Hammer,
  Hand,
  Images,
  Keyboard,
  KeyRound,
  LayoutGrid,
  Maximize2,
  Minimize2,
  MoonStar,
  Paintbrush,
  PanelLeft,
  Pin,
  Printer,
  Puzzle,
  Redo2,
  RotateCw,
  Rows2,
  Search,
  Settings,
  Share,
  Sparkles,
  SquarePlus,
  SquareTerminal,
  Star,
  Sun,
  TextCursorInput,
  Trash2,
  TriangleAlert,
  Undo2,
  UnfoldVertical,
  UserRound,
  Video,
  VolumeX,
  Wifi,
  ZoomIn,
  ZoomOut,
  type LucideIcon
} from 'lucide-react'
import { barEntries, barTarget, type BarContext, type BarEntry, type folderPathQuery } from '@shared/barActions'

const icons: Record<string, LucideIcon> = {
  AppWindowMac, Camera, FoldVertical, Languages, Monitor, Route, ShieldCheck, Volume2, Archive, ArrowLeft, ArrowLeftToLine, ArrowRight, ArrowRightToLine, ArrowUpLeft, Book, BookOpen, Braces, ChevronRight, CircleArrowDown, CircleArrowLeft, CirclePlus, CircleX, ClipboardList, Columns2, Compass, Copy, CopyPlus, CornerRightDown, Crosshair, Download, File, FolderClosed, Hammer, Hand, Images, Keyboard, KeyRound, LayoutGrid, Maximize2, Minimize2, MoonStar, Paintbrush, PanelLeft, Pin, Printer, Puzzle, Redo2, RotateCw, Rows2, Search, Settings, Share, Sparkles, SquarePlus, SquareTerminal, Star, Sun, TextCursorInput, Trash2, TriangleAlert, Undo2, UnfoldVertical, UserRound, Video, VolumeX, Wifi, ZoomIn, ZoomOut
}

export interface BarAction extends Omit<BarEntry, 'intent' | 'icon'> {
  icon: LucideIcon
  target?: () => string
  run: () => void
}

export function barActions(context: BarContext, choose: (id: string, target: string) => void): BarAction[] {
  return barEntries(context).map(entry => ({
    ...entry,
    icon: icons[entry.icon],
    target: () => barTarget(context, entry),
    run: () => choose(entry.id, barTarget(context, entry))
  }))
}

/** What the input shows while the action is selected with the arrow keys. */
export const actionText = (a: BarAction): string => (a.argument ? `${a.title} ${a.argument.name}` : a.title)

/** 4: exact action, menu label or argument. 3: prefix. 2: word match. 1: substring or keyword. */
export function matchAction(a: BarAction, q: string, folder: ReturnType<typeof folderPathQuery>): number {
  const title = a.title.toLowerCase()
  const name = a.argument?.name.normalize().toLowerCase() ?? ''
  const full = name ? `${title} ${name}` : title
  if (q === name || q === full) return 4
  // Use the same labels as the menus and shortcut editor without duplicating rows.
  const label = q.replace(/\.\.\.$/, '…')
  if (label === title || label === title.replace(/…$/, '') || label === a.menuTitle || label === a.menuTitle?.replace(/…$/, '')) return 4
  if (a.keywords?.some(k => k.includes(' ') && k.normalize() === q)) return 4
  if (full.startsWith(q) || (name && name.startsWith(q)) || (q.includes(' ') && (a.menuTitle?.startsWith(q) || a.keywords?.some(k => k.normalize().startsWith(q))))) return 3
  if (folder && a.argument?.path) {
    if (folder.title && folder.title !== title) return 0
    if (!name.startsWith(folder.leaf) || !folder.matches(a.argument.path)) return 0
    if (!folder.title) return 2
    return name === folder.leaf ? 4 : 3
  }
  const path = a.argument?.path?.join(' / ').normalize().toLowerCase()
  const words = `${full} ${path ?? ''}`.split(/[\s/]+/)
  if (words.some((w) => w.startsWith(q))) return 2
  if (q.includes(' ') && q.length <= 120) {
    const terms = q.split(/\s+/)
    if (terms.every(term => words.some(word => word.startsWith(term)))) return 2
  }
  if (full.includes(q) || a.keywords?.some((k) => k.startsWith(q))) return 1
  return 0
}
