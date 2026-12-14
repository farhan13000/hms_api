-- AlterTable
ALTER TABLE "pharmacy_sale_lines" ADD COLUMN     "dosage" TEXT;

-- CreateIndex
CREATE INDEX "pharmacy_sales_invoice_no_idx" ON "pharmacy_sales"("invoice_no");
