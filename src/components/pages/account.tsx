import { useWallet } from "../providers/viem-wallet-provider"

export default function AccountPage() {
  const { initializing, isConnected } = useWallet()

  return (
    <>
      <div>
        <h1>Account</h1>
        {isConnected ? (
          <>
            <h4>This is section heading</h4>
            <h6>This is subsection heading</h6>
            <p>And this is a paragraph.</p>
          </>
        ) : (
          <>
            {!initializing && (
              <>
                <h4>Connect your wallet to access account</h4>
                <h6>This is subsection heading</h6>
                <p>And here goes the paragraph</p>
              </>
            )}
          </>
        )}
      </div>
    </>
  )
}
