import { Component, lazy, Suspense } from "react";
import { Package } from "lucide-react";
import { DetailUtilitySection } from "@/components/orders/DetailSurface";

const OrderPanel = lazy(() => import("./OrderPanel"));

// A failed optional chunk must never take the rest of the order editor down.
class PanelBoundary extends Component<
  { orderId: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed)
      return (
        <p role="alert" className="text-xs text-muted-foreground">
          Carton Studio is unavailable. Save your work before refreshing.
        </p>
      );
    return (
      <Suspense
        fallback={
          <p role="status" className="text-xs">
            Loading packaging…
          </p>
        }
      >
        <OrderPanel orderId={this.props.orderId} />
      </Suspense>
    );
  }
}

export default function OrderPackaging({
  orderId,
  active,
}: {
  orderId: string;
  active: boolean;
}) {
  return (
    <DetailUtilitySection
      title="Packaging"
      icon={<Package className="h-4 w-4 text-muted-foreground" />}
    >
      {active && <PanelBoundary key={orderId} orderId={orderId} />}
    </DetailUtilitySection>
  );
}
