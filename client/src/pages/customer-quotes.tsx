import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { buildOrderDetailReturnPath } from "@/lib/listDetailNavigationContext";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ConvertQuoteToOrderDialog, type ConvertQuoteFormValues } from "@/components/convert-quote-to-order-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { FileText, Package, Eye, ArrowLeft } from "lucide-react";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { useConvertQuoteToOrder } from "@/hooks/useOrders";
import { QuoteSourceBadge } from "@/components/quote-source-badge";
import type { QuoteWithRelations } from "@shared/schema";

export default function CustomerQuotes() {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [convertDialogOpen, setConvertDialogOpen] = useState(false);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null);

  const convertToOrder = useConvertQuoteToOrder();

  const { data: quotes, isLoading } = useQuery<QuoteWithRelations[]>({
    queryKey: ["/api/quotes", { source: "customer_quick_quote" }],
    queryFn: async () => {
      const params = new URLSearchParams({ source: "customer_quick_quote" });
      const url = `/api/quotes?${params.toString()}`;
      const response = await fetch(url, { credentials: "include" });
      
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`${response.status}: ${text}`);
      }
      
      return response.json();
    },
  });

  const handleConvertToOrder = (quoteId: string) => {
    setSelectedQuoteId(quoteId);
    setConvertDialogOpen(true);
  };

  const handleConfirmConvert = async (values: ConvertQuoteFormValues) => {
    if (!selectedQuoteId) return;
    
    const quote = quotes?.find(q => q.id === selectedQuoteId);
    console.log('[CUSTOMER QUOTES] Converting quote to order:', {
      quoteId: selectedQuoteId,
      quoteNumber: quote?.quoteNumber,
      customerId: quote?.customerId,
      contactId: quote?.contactId,
      source: quote?.source,
    });

    try {
      const result = await convertToOrder.mutateAsync({
        quoteId: selectedQuoteId,
        priority: values.priority,
        notesInternal: values.notes || undefined,
        dueDate: values.dueDate || undefined,
        promisedDate: values.promisedDate || undefined,
        deadlineJson: values.deadlineJson,
        selectedLineIds: values.selectedLineIds,
        expectedSourceFingerprint: values.expectedSourceFingerprint,
      });
      const order = result?.data?.order;

      console.log('[CUSTOMER QUOTES] Quote converted successfully:', result);

      setConvertDialogOpen(false);
      setSelectedQuoteId(null);

      toast({
        title: "Order created",
        description: `Selected lines from quote ${quote?.quoteNumber} added to order ${order?.orderNumber}`,
      });

      if (order?.id) {
        navigate(buildOrderDetailReturnPath(`/orders/${order.id}`, `${window.location.pathname}${window.location.search}${window.location.hash}`));
      }
    } catch (error) {
      console.error('[CUSTOMER QUOTES] Conversion error:', error);
      toast({
        title: "Error Converting Quote",
        description: error instanceof Error ? error.message : "Failed to convert quote to order. Please try again.",
        variant: "destructive",
      });
    }
  };

  if (isLoading) {
    return (
      <div className="container mx-auto p-6 space-y-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  return (
    <div className="container mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Button variant="ghost" onClick={() => navigate("/")}>
            <ArrowLeft className="w-4 h-4 mr-2" />
            Back to Dashboard
          </Button>
          <div>
            <h1 className="text-3xl font-bold">My Quotes</h1>
            <p className="text-muted-foreground mt-1">
              View and manage your saved quotes
            </p>
          </div>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Your Saved Quotes</CardTitle>
          <CardDescription>
            {quotes?.length ?? 0} quote{quotes?.length !== 1 ? 's' : ''} found
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!quotes || quotes.length === 0 ? (
            <div className="py-16 text-center">
              <FileText className="w-12 h-12 mx-auto mb-4 text-muted-foreground" />
              <p className="text-muted-foreground mb-2">No quotes found</p>
              <p className="text-sm text-muted-foreground mb-4">
                Create your first quote using the calculator
              </p>
              <Button onClick={() => navigate("/")}>
                Go to Calculator
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Quote #</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Reference</TableHead>
                    <TableHead>Items</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead className="text-right">Total</TableHead>
                    <TableHead className="w-[180px]">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {quotes.map((quote) => (
                    <TableRow 
                      key={quote.id}
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => navigate(`/quotes/${quote.id}`)}
                    >
                      <TableCell>
                        <span className="font-mono text-titan-accent hover:text-titan-accent-hover hover:underline cursor-pointer">
                          {quote.quoteNumber || 'N/A'}
                        </span>
                      </TableCell>
                      <TableCell>
                        {format(new Date(quote.createdAt), 'MMM d, yyyy')}
                      </TableCell>
                      <TableCell>
                        {quote.customerName || <span className="text-muted-foreground">—</span>}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">
                          {quote.lineItems?.length || 0} items
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <QuoteSourceBadge source={quote.source} />
                      </TableCell>
                      <TableCell className="text-right font-mono font-medium">
                        ${parseFloat(quote.totalPrice).toFixed(2)}
                      </TableCell>
                      <TableCell onClick={(e) => e.stopPropagation()}>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => navigate(`/quotes/${quote.id}`)}
                          >
                            <Eye className="w-4 h-4 mr-1" />
                            View
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => handleConvertToOrder(quote.id)}
                          >
                            <Package className="w-4 h-4 mr-1" />
                            Order
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <ConvertQuoteToOrderDialog
        open={convertDialogOpen}
        quoteId={selectedQuoteId}
        requestedDeadline={quotes?.find(quote => quote.id === selectedQuoteId)?.deadlineJson?.requested}
        isLoading={convertToOrder.isPending}
        onOpenChange={open => { setConvertDialogOpen(open); if (!open) setSelectedQuoteId(null); }}
        onSubmit={handleConfirmConvert}
      />
    </div>
  );
}
