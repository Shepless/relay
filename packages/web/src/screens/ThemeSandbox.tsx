import { Info, PanelRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { ThemeControls } from '../components/ThemeControls';
import type { ThemePreference } from '../components/theme-preference';
import { useSlideOver } from '../layouts/slide-over';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { VirtualList } from '../ui/virtual-list';

const BUTTONS = ['default', 'secondary', 'outline', 'ghost', 'destructive', 'link'] as const;
const BADGES: readonly BadgeVariant[] = ['default', 'secondary', 'outline', 'success', 'warning', 'info', 'destructive'];
const FONTS = [
  { label: 'Inter (Original, Graphite)', family: "'Inter Variable'" },
  { label: 'IBM Plex Sans (Midnight)', family: "'IBM Plex Sans'" },
  { label: 'Geist (Carbon)', family: "'Geist Variable'" },
  { label: 'JetBrains Mono (code)', family: "'JetBrains Mono Variable'" },
] as const;
const ROWS = Array.from({ length: 10_000 }, (_, index) => index + 1);

/** The home page until the screens arrive: the theme switcher beside every shadcn/ui component, for the owner to judge. */
export function ThemeSandbox({ themePreference }: { readonly themePreference: ThemePreference }) {
  const slideOver = useSlideOver();
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-4 md:p-8">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Theme & components</h1>
        <p className="text-sm text-muted-foreground">Pick a surface tint and a highlight; every component below follows them.</p>
      </div>
      <Section title="Theme" description="Saved to Relay's settings; a failed save puts the previous theme back.">
        <ThemeControls preference={themePreference} />
      </Section>
      <div className="grid gap-6 md:grid-cols-2">
        <Section title="Buttons" description="Every variant at its default size.">
          <div className="flex flex-wrap gap-2">
            {BUTTONS.map((variant) => (
              <Button key={variant} variant={variant}>
                {variant}
              </Button>
            ))}
          </div>
        </Section>
        <Section title="Badges" description="Status badges read the tint's status colours.">
          <div className="flex flex-wrap gap-2">
            {BADGES.map((variant) => (
              <Badge key={variant} variant={variant}>
                {variant}
              </Badge>
            ))}
          </div>
        </Section>
        <Section title="Slide-over and tooltip" description="The one contextual slide-over; there is no permanent right panel.">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              onClick={() => slideOver.open({ title: 'Slide-over', description: 'Pages open details here.', body: <p className="text-sm">Contextual detail goes here.</p> })}
            >
              <PanelRight /> Open slide-over
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="About tooltips">
                  <Info />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Tooltips take the highlight colour</TooltipContent>
            </Tooltip>
          </div>
        </Section>
        <Section title="Fonts" description="Self-hosted, bundled with the app.">
          <ul className="flex flex-col gap-1 text-sm">
            {FONTS.map((font) => (
              <li key={font.label} style={{ fontFamily: font.family }}>
                {font.label}: The quick brown fox jumps over the lazy dog
              </li>
            ))}
          </ul>
        </Section>
      </div>
      <Section title="Virtual list" description="10,000 rows; only those in view are drawn.">
        <VirtualList
          label="Sample rows"
          items={ROWS}
          estimateSize={32}
          getKey={(row) => row}
          className="h-64 rounded-md border"
          renderItem={(row) => <div className="border-b px-3 py-1.5 font-mono text-xs">Row {row}</div>}
        />
      </Section>
    </div>
  );
}

function Section({ title, description, children }: { readonly title: string; readonly description: string; readonly children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
