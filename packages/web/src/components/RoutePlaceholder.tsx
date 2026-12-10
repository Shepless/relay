import { PROJECT_NAV, SYSTEM_NAV, type RouteId } from '../layouts/nav';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';

/** A page whose screen is not built yet: it says so, rather than showing an empty frame. */
export function RoutePlaceholder({ route }: { readonly route: Exclude<RouteId, 'home'> }) {
  const label = [...PROJECT_NAV, ...SYSTEM_NAV].find((item) => item.id === route)?.label ?? route;
  return (
    <div className="p-4 md:p-8">
      <Card>
        <CardHeader>
          <CardTitle>{label}</CardTitle>
          <CardDescription>This page arrives with its own screen in a later slice.</CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
