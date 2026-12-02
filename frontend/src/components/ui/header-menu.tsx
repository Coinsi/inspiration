import { useRef, type RefObject, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { Button } from "./button";
import { cn } from "@/lib/utils";

function MenuSurface({ opener, ...props }: DropdownMenu.DropdownMenuContentProps & {
  opener: RefObject<HTMLButtonElement>;
}) {
  return <DropdownMenu.Content collisionPadding={8} loop data-action-menu
    onCloseAutoFocus={event => {
      // A menu action may have moved focus into a newly opened dialog.
      const dialog = document.activeElement?.closest('[aria-modal="true"]');
      if (dialog && !dialog.contains(opener.current)) event.preventDefault();
    }}
    {...props}
  />;
}

/** Header and object menus share Radix placement, roving focus and dismissal. */
export function HeaderMenu({
  label, trigger, children, align = "right", className,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  align?: "left" | "right";
  className?: string;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu.Root modal={false}>
      <div className={cn("min-w-0", className)}>
        <DropdownMenu.Trigger ref={opener} type="button" aria-label={label} title={label}
          className="flex h-11 md:h-9 max-w-full items-center gap-2 rounded-lg px-2 text-sm transition-colors hover:bg-elevated data-[state=open]:bg-elevated">
          {trigger}
        </DropdownMenu.Trigger>
      </div>
      <DropdownMenu.Portal>
        <MenuSurface opener={opener} align={align === "left" ? "start" : "end"} sideOffset={6}
          aria-label={label}
          className="studio-popup z-[110] w-64 max-w-[calc(100vw-16px)] max-h-[min(480px,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto overscroll-contain rounded-xl border bg-card p-1.5 shadow-xl">
          {children}
        </MenuSurface>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function HeaderMenuItem({ children }: { children: ReactNode }) {
  return <DropdownMenu.Item asChild className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm outline-none data-[highlighted]:bg-elevated">
    {children}
  </DropdownMenu.Item>;
}

/** Object actions use Radix for keyboard navigation, focus and viewport collision handling. */
export function ActionMenu({ label, children, trigger }: {
  label: string;
  children: ReactNode;
  trigger?: ReactNode;
}) {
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
        <MenuSurface opener={opener} align="end" sideOffset={4} aria-label={label}
          className="studio-popup z-[110] min-w-44 max-w-[calc(100vw-16px)] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto rounded-lg border bg-card p-1 shadow-lg"
          onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
          {children}
        </MenuSurface>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function ActionMenuItem({ danger, className, ...props }: DropdownMenu.DropdownMenuItemProps & { danger?: boolean }) {
  return <DropdownMenu.Item {...props} className={cn(
    "flex min-h-10 cursor-pointer select-none items-center gap-2.5 rounded-md px-3 py-2 text-sm outline-none data-[highlighted]:bg-elevated data-[disabled]:cursor-default data-[disabled]:opacity-50 [&_svg]:size-4",
    danger && "text-danger", className,
  )} />;
}

export const ActionMenuSeparator = () => <DropdownMenu.Separator className="my-1 border-t" />;
