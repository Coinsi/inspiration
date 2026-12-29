import { useI18n } from "@/lib/i18n";
import { forwardRef, useRef, type RefObject, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { Button } from "./button";
import { cn } from "@/lib/utils";

const MenuSurface = forwardRef<HTMLDivElement, DropdownMenu.DropdownMenuContentProps & {
  opener: RefObject<HTMLButtonElement>;
}>(function MenuSurface({ opener, ...props }, ref) {
  return <DropdownMenu.Content ref={ref} collisionPadding={8} loop data-action-menu
    onEscapeKeyDown={event => {
      // Radix listens during capture. Leave the first Escape to the search field.
      const field = event.target;
      if (event.isComposing || (field instanceof HTMLInputElement && field.matches("[data-search-input]") && field.value)) {
        event.preventDefault();
      }
    }}
    onCloseAutoFocus={event => {
      // A menu action may have moved focus into a newly opened dialog.
      const dialog = document.activeElement?.closest('[aria-modal="true"]');
      if (dialog && !dialog.contains(opener.current)) event.preventDefault();
    }}
    {...props}
  />;
});

/** Header and object menus share Radix placement, roving focus and dismissal. */
export function HeaderMenu({
  label, triggerLabel, trigger, children, align = "right", className, triggerClassName, contentClassName,
}: {
  label: string;
  triggerLabel?: string;
  trigger: ReactNode;
  children: ReactNode;
  align?: "left" | "right";
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
}) {
  useI18n();
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu.Root modal={false}>
      <div className={cn("min-w-0", className)}>
        <DropdownMenu.Trigger ref={opener} type="button" aria-label={triggerLabel ?? label} title={label}
          className={cn("flex h-11 md:h-9 max-w-full items-center gap-2 rounded-lg px-2 text-sm transition-colors hover:bg-elevated data-[state=open]:bg-elevated", triggerClassName)}>
          {trigger}
        </DropdownMenu.Trigger>
      </div>
      <DropdownMenu.Portal>
        <MenuSurface opener={opener} align={align === "left" ? "start" : "end"} sideOffset={6}
          aria-label={label}
          className={cn("studio-popup z-[110] w-64 max-w-[calc(100vw-16px)] max-h-[min(480px,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto overscroll-contain", contentClassName)}>
          {children}
        </MenuSurface>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function HeaderMenuItem({ children, disabled, textValue, onSelect }: {
  children: ReactNode;
  disabled?: boolean;
  textValue?: string;
  onSelect?: (event: Event) => void;
}) {
  return <DropdownMenu.Item asChild disabled={disabled} textValue={textValue} onSelect={onSelect} className="studio-menu-item flex w-full items-center gap-3 text-left text-sm">
    {children}
  </DropdownMenu.Item>;
}

/** Object actions use Radix for keyboard navigation, focus and viewport collision handling. */
export function ActionMenu({ label, children, trigger }: {
  label: string;
  children: ReactNode;
  trigger?: ReactNode;
}) {
  useI18n();
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button ref={opener} type="button" variant="ghost" size={trigger ? "sm" : "icon"}
          aria-label={label} title={label} onClick={event => event.stopPropagation()}>
          {trigger ?? <MoreHorizontal size={18} aria-hidden />}
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <MenuSurface opener={opener} align="end" sideOffset={6} aria-label={label}
          className="studio-popup z-[110] min-w-44 max-w-[calc(100vw-16px)] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto"
          onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
          {children}
        </MenuSurface>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function ActionMenuItem({ danger, className, ...props }: DropdownMenu.DropdownMenuItemProps & { danger?: boolean }) {
  return <DropdownMenu.Item {...props} className={cn(
    "studio-menu-item flex cursor-pointer select-none items-center gap-2.5 text-sm data-[disabled]:cursor-default data-[disabled]:opacity-50 [&_svg]:size-4",
    danger && "text-danger", className,
  )} />;
}

export const ActionMenuSeparator = () => <DropdownMenu.Separator className="my-1 border-t" />;
