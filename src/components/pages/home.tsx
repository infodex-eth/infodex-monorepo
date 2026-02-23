import { useViem } from "@/components/providers/viem-provider"
import { useEffect, useState } from "preact/hooks"

export default function HomePage() {
  const client = useViem()
  const [blockNum, setBlockNum] = useState(0n)

  useEffect(() => {
    const unwatch = client.watchBlockNumber({
      onBlockNumber: (blockNumber) => setBlockNum(blockNumber),
      pollingInterval: 5_000,
      emitOnBegin: true,
    })

    return unwatch
  }, [])

  return (
    <div>
      <h3>Current block number: {blockNum}</h3>
      {Array.from({ length: 50 }).map((_, i) => (
        <p key={i}>"Foot"</p>
      ))}
    </div>
  )
}
