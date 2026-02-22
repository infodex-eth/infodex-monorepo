import { useViem } from "@/components/providers/wallet"
import { useEffect, useState } from "preact/hooks"

export default function HomePage() {
  const client = useViem()
  const [blockNum, setBlockNum] = useState(0n)

  useEffect(() => {
    client
      .withCache({ ttlSeconds: 10 })
      .getBlockNumber()
      .then(setBlockNum)
  }, [])

  return (
    <div>
      <h3>Current block number: {blockNum}</h3>
      {Array.from({ length: 100 }).map((_, i) => (
        <p key={i}>"Foot"</p>
      ))}
    </div>
  )
}
