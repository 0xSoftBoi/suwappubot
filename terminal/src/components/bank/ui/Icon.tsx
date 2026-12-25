/** Bank icon set: Phosphor Regular, one weight, one grid. Names are stable; add new ones here only. */
import {
  ArrowUpRight, ArrowDownLeft, ArrowsLeftRight, DotsThree, Plus, CreditCard, TrendUp, Check, Clock, X, Warning, CaretLeft, CaretRight, CaretDown,
  Copy, Export, MagnifyingGlass, LinkSimple, Backspace, Tray, Bank, HandCoins, Receipt, UsersThree, Buildings, Robot, ShieldCheck, Code,
  GearSix, Terminal, ListBullets, ArrowLineDown, ArrowLineUp, Eye, EyeSlash, User, Download, Lock, House,
  type Icon as PhosphorIcon,
} from '@phosphor-icons/react'

const P = {
  send: ArrowUpRight,
  receive: ArrowDownLeft,
  convert: ArrowsLeftRight,
  more: DotsThree,
  plus: Plus,
  card: CreditCard,
  earn: TrendUp,
  check: Check,
  clock: Clock,
  cross: X,
  alert: Warning,
  back: CaretLeft,
  chevron: CaretRight,
  down: CaretDown,
  copy: Copy,
  share: Export,
  search: MagnifyingGlass,
  link: LinkSimple,
  backspace: Backspace,
  inbox: Tray,
  bank: Bank,
  borrow: HandCoins,
  invoice: Receipt,
  people: UsersThree,
  business: Buildings,
  agent: Robot,
  privacy: ShieldCheck,
  code: Code,
  settings: GearSix,
  terminal: Terminal,
  activity: ListBullets,
  home: House,
  addMoney: ArrowLineDown,
  cashOut: ArrowLineUp,
  eye: Eye,
  eyeOff: EyeSlash,
  user: User,
  download: Download,
  lock: Lock,
} satisfies Record<string, PhosphorIcon>

export type IconName = keyof typeof P

export function Icon({ name, size = 24, className = '', label }: { name: IconName; size?: number; className?: string; label?: string }) {
  const C = P[name]
  return <C size={size} weight="regular" className={className} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />
}
