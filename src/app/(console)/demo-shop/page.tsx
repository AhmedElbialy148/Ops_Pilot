import type { Metadata } from "next";
import { Badge } from "@/components/ui/badge";
import { requirePageSession } from "@/server/auth/session";
import { shopStatus } from "@/server/demo-shop/shop";
import styles from "./demo-shop.module.css";
import { ShopPartCard } from "./shop-part";

export const metadata: Metadata = { title: "Demo shop" };

export default async function DemoShopPage() {
  const { workspaceId } = await requirePageSession();
  const parts = await shopStatus(workspaceId);
  const failing = parts.filter((part) => part.incident).length;
  return (
    <div className={styles.page}>
      <div className={styles.intro}>
        <Badge>Simulated shop</Badge>
        <h1>Demo shop</h1>
        <p>
          This shop is not real. Break a part of it, and it sends the logs that a failing app would send. OpsPilot
          reads them and opens an incident by itself.
        </p>
      </div>
      <h2 className={styles.status}>
        {failing === 0 ? "Everything works" : `${failing} of ${parts.length} parts failing`}
      </h2>
      <ul className={styles.parts}>
        {parts.map((part) => (
          <li key={part.key}><ShopPartCard part={part} /></li>
        ))}
      </ul>
    </div>
  );
}
