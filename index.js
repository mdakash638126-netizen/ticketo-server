const express = require('express');
const dotenv = require('dotenv');
const cors = require('cors');
const Stripe = require('stripe');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
dotenv.config();
const app = express();
const port = process.env.PORT || 5000;

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

app.use(cors());

// MongoDB collections
let organizationCollection;
let eventsCollection;
let usersCollection;
let bookingCollection;
let paymentCollection;

const getTransactionId = (session) =>
  typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id || null;

// ======================================
// STRIPE WEBHOOK (must be BEFORE express.json())
// ======================================

app.post(
  '/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(500).send({ message: 'Stripe is not configured' });
      }

      let stripeEvent;

      try {
        stripeEvent = stripe.webhooks.constructEvent(
          req.body,
          req.headers['stripe-signature'],
          process.env.STRIPE_WEBHOOK_SECRET
        );
      } catch (error) {
        console.error('STRIPE SIGNATURE ERROR:', error.message);
        return res.status(400).send({
          message: 'Invalid Stripe webhook signature',
        });
      }

      if (stripeEvent.type === 'checkout.session.completed') {
        const session = stripeEvent.data.object;

        // Organizer premium payment
        if (session.metadata?.purpose === 'organizer_premium') {
          const organizerEmail = session.metadata.organizerEmail;

          if (
            !organizerEmail ||
            session.payment_status !== 'paid' ||
            session.mode !== 'payment' ||
            session.amount_total !== 4900 ||
            session.currency !== 'usd'
          ) {
            return res.status(400).send({ message: 'Invalid premium payment' });
          }

          const existingPayment = await paymentCollection.findOne({
            stripeSessionId: session.id,
          });

          if (existingPayment) {
            return res.status(200).send({
              received: true,
              message: 'Payment already processed',
            });
          }

          const userResult = await usersCollection.updateOne(
            { email: organizerEmail },
            { $set: { isPremium: true, premiumActivatedAt: new Date() } }
          );

          if (userResult.matchedCount === 0) {
            return res.status(500).send({
              message: 'Organizer account not found',
            });
          }

          await paymentCollection.insertOne({
            userEmail: organizerEmail,
            amount: 49,
            currency: 'usd',
            paymentType: 'organizer_premium',
            paymentStatus: 'paid',
            stripeSessionId: session.id,
            transactionId: getTransactionId(session),
            paidAt: new Date(),
          });

          console.log('ORGANIZER PREMIUM ACTIVATED:', organizerEmail);
        }

        // Event ticket payment
        if (session.metadata?.purpose === 'event_ticket') {
          const { eventId, attendeeEmail, quantity } = session.metadata;
          const ticketQuantity = Number(quantity);

          if (
            !ObjectId.isValid(eventId) ||
            !attendeeEmail ||
            !Number.isInteger(ticketQuantity) ||
            ticketQuantity < 1 ||
            ticketQuantity > 10 ||
            session.payment_status !== 'paid' ||
            session.mode !== 'payment' ||
            session.currency !== 'usd'
          ) {
            return res.status(400).send({
              message: 'Invalid event ticket payment',
            });
          }

          const payment = await paymentCollection.findOne({
            stripeSessionId: session.id,
            paymentType: 'event_ticket',
          });

          if (!payment) {
            return res.status(404).send({
              message: 'Booking payment record not found',
            });
          }

          if (
            Number(session.amount_total) !==
            Math.round(Number(payment.amount) * 100)
          ) {
            return res.status(400).send({ message: 'Payment amount mismatch' });
          }

          const transactionId = getTransactionId(session);

          // One booking per Stripe session
          await bookingCollection.updateOne(
            { stripeSessionId: session.id },
            {
              $setOnInsert: {
                eventId,
                evetId: eventId,
                eventTitle: payment.eventTitle,
                attendeeEmail,
                quantity: ticketQuantity,
                amount: Number(payment.amount),
                currency: 'usd',
                transactionId,
                paymentStatus: 'paid',
                bookingDate: new Date(),
              },
            },
            { upsert: true }
          );

          await paymentCollection.updateOne(
            { stripeSessionId: session.id, paymentStatus: 'pending' },
            {
              $set: {
                paymentStatus: 'paid',
                transactionId,
                paidAt: new Date(),
              },
            }
          );

          console.log(
            'EVENT BOOKING PAYMENT SUCCESS:',
            attendeeEmail,
            eventId,
            ticketQuantity
          );
        }
      }

      // Expired checkout: release reserved tickets
      if (stripeEvent.type === 'checkout.session.expired') {
        const session = stripeEvent.data.object;

        if (session.metadata?.purpose === 'event_ticket') {
          const payment = await paymentCollection.findOne({
            stripeSessionId: session.id,
            paymentType: 'event_ticket',
            paymentStatus: 'pending',
          });

          if (payment) {
            const updateResult = await paymentCollection.updateOne(
              { _id: payment._id, paymentStatus: 'pending' },
              { $set: { paymentStatus: 'expired', expiredAt: new Date() } }
            );

            if (updateResult.modifiedCount === 1) {
              await eventsCollection.updateOne(
                { _id: new ObjectId(payment.eventId) },
                { $inc: { availableSeats: Number(payment.quantity) } }
              );
            }
          }
        }
      }

      return res.status(200).send({ received: true });
    } catch (error) {
      console.error('STRIPE WEBHOOK ERROR:', error);
      return res.status(500).send({ message: 'Webhook processing failed' });
    }
  }
);

// JSON middleware comes AFTER the webhook and BEFORE other routes
app.use(express.json());

// ======================================
// VERIFY EVENT TICKET PAYMENT
// ======================================

app.get('/api/stripe/verify-event-payment/:sessionId', async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({ message: 'Stripe is not configured' });
    }

    const { sessionId } = req.params;

    if (!sessionId || !sessionId.startsWith('cs_')) {
      return res.status(400).json({ message: 'Invalid session ID' });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (
      session.metadata?.purpose !== 'event_ticket' ||
      session.payment_status !== 'paid'
    ) {
      return res.status(400).json({ message: 'Payment is not successful' });
    }

    const booking = await bookingCollection.findOne({
      stripeSessionId: sessionId,
      paymentStatus: 'paid',
    });

    if (!booking) {
      return res.status(202).json({
        success: false,
        pending: true,
        message: 'Booking confirmation is pending',
      });
    }

    return res.status(200).json({
      success: true,
      booking: {
        eventId: booking.eventId,
        eventTitle: booking.eventTitle,
        attendeeEmail: booking.attendeeEmail,
        quantity: booking.quantity,
        amount: booking.amount,
        currency: booking.currency,
        transactionId: booking.transactionId,
        bookingDate: booking.bookingDate,
        paymentStatus: booking.paymentStatus,
      },
    });
  } catch (error) {
    console.error('PAYMENT VERIFICATION ERROR:', error);
    return res.status(500).json({ message: 'Payment verification failed' });
  }
});

// ======================================
// STRIPE: CREATE EVENT TICKET CHECKOUT
// ======================================

app.post('/api/stripe/create-event-checkout', async (req, res) => {
  let reservedEventId = null;
  let reservedQuantity = 0;

  try {
    if (!stripe) {
      return res.status(500).send({ message: 'Stripe secret key is missing' });
    }

    const { eventId, attendeeEmail, quantity } = req.body || {};
    const ticketQuantity = Number(quantity);

    if (
      !eventId ||
      !ObjectId.isValid(eventId) ||
      !attendeeEmail ||
      !Number.isInteger(ticketQuantity) ||
      ticketQuantity < 1 ||
      ticketQuantity > 10
    ) {
      return res.status(400).send({ message: 'Invalid booking information' });
    }

    const attendee = await usersCollection.findOne({ email: attendeeEmail });

    if (
      !attendee ||
      String(attendee.role || '').toLowerCase() !== 'attendee'
    ) {
      return res.status(403).send({
        message: 'Only attendees can book tickets',
      });
    }

    const event = await eventsCollection.findOne({
      _id: new ObjectId(eventId),
    });

    if (!event) {
      return res.status(404).send({ message: 'Event not found' });
    }

    const ticketPrice = Number(event.ticketPrice);

    if (!Number.isFinite(ticketPrice) || ticketPrice <= 0) {
      return res.status(400).send({ message: 'Invalid ticket price' });
    }

    const totalAmount = Number((ticketPrice * ticketQuantity).toFixed(2));

    // Reserve tickets atomically to prevent overselling
    const seatUpdate = await eventsCollection.updateOne(
      {
        _id: new ObjectId(eventId),
        availableSeats: { $gte: ticketQuantity },
      },
      { $inc: { availableSeats: -ticketQuantity } }
    );

    if (seatUpdate.modifiedCount !== 1) {
      return res.status(400).send({ message: 'Not enough tickets available' });
    }

    reservedEventId = eventId;
    reservedQuantity = ticketQuantity;

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

    const checkoutSession = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: attendeeEmail,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: event.title || 'Ticketo Event Ticket',
              description: `${ticketQuantity} ticket(s)`,
            },
            unit_amount: Math.round(ticketPrice * 100),
          },
          quantity: ticketQuantity,
        },
      ],
      metadata: {
        purpose: 'event_ticket',
        eventId,
        attendeeEmail,
        quantity: String(ticketQuantity),
      },
      success_url: `${frontendUrl}/booking/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${frontendUrl}/booking/${eventId}?quantity=${ticketQuantity}&canceled=true`,
      // small buffer above Stripe's 30 minute minimum
      expires_at: Math.floor(Date.now() / 1000) + 1860,
    });

    await paymentCollection.insertOne({
      eventId,
      eventTitle: event.title || 'Event',
      userEmail: attendeeEmail,
      attendeeEmail,
      quantity: ticketQuantity,
      amount: totalAmount,
      currency: 'usd',
      paymentType: 'event_ticket',
      paymentStatus: 'pending',
      stripeSessionId: checkoutSession.id,
      createdAt: new Date(),
    });

    reservedEventId = null;
    reservedQuantity = 0;

    return res.status(200).send({
      message: 'Checkout session created',
      url: checkoutSession.url,
      sessionId: checkoutSession.id,
    });
  } catch (error) {
    console.error('EVENT CHECKOUT ERROR:', error);

    if (reservedEventId && reservedQuantity > 0) {
      await eventsCollection.updateOne(
        { _id: new ObjectId(reservedEventId) },
        { $inc: { availableSeats: reservedQuantity } }
      );
    }

    return res.status(500).send({
      message: 'Could not create event checkout session',
    });
  }
});

// ======================================
// GET ORGANIZER PREMIUM STATUS
// ======================================

app.get('/api/users/premium/:email', async (req, res) => {
  try {
    const user = await usersCollection.findOne(
      { email: req.params.email },
      { projection: { isPremium: 1 } }
    );

    if (!user) {
      return res.status(404).send({ message: 'Organizer account not found' });
    }

    res.send({ isPremium: user.isPremium === true });
  } catch (error) {
    console.error('GET PREMIUM STATUS ERROR:', error);
    res.status(500).send({ message: 'Failed to load premium status' });
  }
});

// ======================================
// MONGODB CONNECTION
// ======================================

const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    const db = client.db('ticketo');

    organizationCollection = db.collection('organizations');
    eventsCollection = db.collection('events');
    usersCollection = db.collection('user'); // Better Auth user collection
    bookingCollection = db.collection('bookings');
    paymentCollection = db.collection('payments');

    const uniqueSession = {
      unique: true,
      partialFilterExpression: { stripeSessionId: { $type: 'string' } },
    };
    await paymentCollection.createIndex({ stripeSessionId: 1 }, uniqueSession);
    await bookingCollection.createIndex({ stripeSessionId: 1 }, uniqueSession);

    // ---------- ORGANIZER OVERVIEW ----------
    app.get('/api/organizer/overview/:email', async (req, res) => {
      try {
        const { email } = req.params;

        const events = await eventsCollection
          .find({
            $or: [{ organizerEmail: email }, { organizationEmail: email }],
          })
          .project({ _id: 1 })
          .toArray();

        const totalEvents = events.length;

        if (totalEvents === 0) {
          return res.send({
            totalEvents: 0,
            totalAttendees: 0,
            totalSoldTickets: 0,
            totalRevenue: 0,
          });
        }

        const eventIds = events.map((event) => event._id.toString());

        const bookings = await bookingCollection
          .find({ evetId: { $in: eventIds } })
          .toArray();

        const paidBookings = bookings.filter(
          (booking) =>
            String(booking.paymentStatus || '').toLowerCase() === 'paid'
        );

        const totalSoldTickets = paidBookings.reduce(
          (total, booking) => total + (Number(booking.quantity) || 0),
          0
        );

        const uniqueAttendees = new Set(
          paidBookings
            .map((booking) => booking.attendeeEmail?.toLowerCase())
            .filter(Boolean)
        );

        const totalRevenue = paidBookings.reduce((total, booking) => {
          const amount = Number(
            String(booking.amount ?? 0).replace(/[$,]/g, '')
          );
          return total + (Number.isFinite(amount) ? amount : 0);
        }, 0);

        return res.send({
          totalEvents,
          totalAttendees: uniqueAttendees.size,
          totalSoldTickets,
          totalRevenue: Number(totalRevenue.toFixed(2)),
        });
      } catch (error) {
        console.error('ORGANIZER OVERVIEW ERROR:', error);
        return res.status(500).send({
          message: 'Failed to load organizer overview statistics',
        });
      }
    });

    // ---------- ORGANIZATIONS ----------
    app.get('/api/organization/:email', async (req, res) => {
      try {
        const result = await organizationCollection.findOne({
          organizerEmail: req.params.email,
        });
        res.send(result);
      } catch (error) {
        console.error('GET ORGANIZATION ERROR:', error);
        res.status(500).send({ message: 'Failed to load organization' });
      }
    });

    app.post('/api/organizations', async (req, res) => {
      try {
        const { organizationName, logo, website, description, organizerEmail } =
          req.body;

        const result = await organizationCollection.insertOne({
          organizationName,
          logo,
          website,
          description,
          organizerEmail,
          createdAt: new Date(),
          status: 'active',
        });

        res.status(201).send(result);
      } catch (error) {
        console.error('CREATE ORGANIZATION ERROR:', error);
        res.status(500).send({ message: 'Failed to create organization' });
      }
    });

    app.patch('/api/organizations/:id', async (req, res) => {
      try {
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: 'Invalid organization ID' });
        }

        const { organizationName, logo, website, description, organizerEmail } =
          req.body;

        const result = await organizationCollection.updateOne(
          { _id: new ObjectId(id) },
          {
            $set: {
              organizationName,
              logo,
              website,
              description,
              organizerEmail,
              updatedAt: new Date(),
            },
          }
        );

        res.send(result);
      } catch (error) {
        console.error('UPDATE ORGANIZATION ERROR:', error);
        res.status(500).send({ message: 'Failed to update organization' });
      }
    });

    // ---------- EVENTS ----------
    app.get('/api/events', async (req, res) => {
      try {
        const { search, category, location } = req.query;
        const query = {};

        if (search) query.title = { $regex: search, $options: 'i' };
        if (category) query.category = { $in: category.split(',') };
        if (location) query.location = location;

        const result = await eventsCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();

        res.status(200).send(result);
      } catch (error) {
        console.error('BROWSE EVENTS ERROR:', error);
        res.status(500).send({ message: 'Failed to load events' });
      }
    });

    app.get('/api/single-events/:id', async (req, res) => {
      try {
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: 'Invalid event ID' });
        }

        const result = await eventsCollection.findOne({
          _id: new ObjectId(id),
        });

        if (!result) {
          return res.status(404).send({ message: 'Event not found' });
        }

        res.send(result);
      } catch (error) {
        console.error('GET SINGLE EVENT ERROR:', error);
        res.status(500).send({ message: 'Failed to load event' });
      }
    });

    app.get('/api/events/:email', async (req, res) => {
      try {
        const { email } = req.params;

        const result = await eventsCollection
          .find({
            $or: [{ organizationEmail: email }, { organizerEmail: email }],
          })
          .sort({ createdAt: -1 })
          .toArray();

        res.send(result);
      } catch (error) {
        console.error('GET ORGANIZER EVENTS ERROR:', error);
        res.status(500).send({ message: 'Failed to load organizer events' });
      }
    });

    // ---------- ATTENDEE BOOKINGS ----------

    // ---------- ATTENDEE BOOKINGS ----------
    app.get('/api/events/booking/:email', async (req, res) => {
      try {
        const result = await bookingCollection
          .find({ attendeeEmail: req.params.email })
          .toArray();

        res.send(result);
      } catch (error) {
        console.error('GET BOOKINGS ERROR:', error);
        res.status(500).send({
          message: 'Failed to load bookings',
        });
      }
    });

    // ---------- ORGANIZER BOOKINGS ----------
   // Organizer Bookings API
app.get('/api/organizer/bookings/:email', async (req, res) => {
  try {
    const organizerEmail = req.params.email;

    const events = await eventsCollection.find({
      $or: [
        { organizerEmail },
        { organizationEmail: organizerEmail },
      ],
    }).toArray();

    if (!events.length) {
      return res.send([]);
    }

    const eventMap = new Map(
      events.map(event => [event._id.toString(), event])
    );

    const eventIds = [...eventMap.keys()];

    const bookings = await bookingCollection.find({
      paymentStatus: 'paid',
      $or: [
        { eventId: { $in: eventIds } },
        { evetId: { $in: eventIds } },
      ],
    }).sort({ bookingDate: -1 }).toArray();

    const result = bookings.map(booking => {
      const eventId = booking.eventId || booking.evetId;
      const event = eventMap.get(eventId);

      return {
        _id: booking._id,
        eventId,
        eventTitle: event?.title || booking.eventTitle || 'Event',
        attendeeEmail: booking.attendeeEmail,
        quantity: Number(booking.quantity || 0),
        amount: Number(booking.amount || 0),
        bookingDate: booking.bookingDate,
        transactionId: booking.transactionId || '',
        paymentStatus: booking.paymentStatus,
      };
    });

    res.send(result);
  } catch (error) {
    console.error('ORGANIZER BOOKINGS ERROR:', error);
    res.status(500).send({
      message: 'Failed to load organizer bookings',
    });
  }
});


// Get all paid bookings for an organizer's events
// app.get('/api/organizer/bookings/:email', async (req, res) => {
//   try {
//     const organizerEmail = decodeURIComponent(req.params.email);

//     // Find organizer's events
//     const events = await eventsCollection
//       .find({
//         $or: [
//           { organizerEmail },
//           { organizationEmail: organizerEmail },
//         ],
//       })
//       .toArray();

//     if (!events.length) {
//       return res.send([]);
//     }

//     // Create event lookup
//     const eventMap = new Map(
//       events.map((event) => [
//         event._id.toString(),
//         event,
//       ])
//     );

//     const eventIds = [...eventMap.keys()];

//     // Find paid bookings for these events
//     const bookings = await bookingCollection
//       .find({
//         paymentStatus: 'paid',
//         $or: [
//           { eventId: { $in: eventIds } },
//           { evetId: { $in: eventIds } },
//         ],
//       })
//       .sort({ bookingDate: -1 })
//       .toArray();

//     // Attach event information
//     const result = bookings.map((booking) => {
//       const id = booking.eventId || booking.evetId;
//       const event = eventMap.get(id);

//       return {
//         _id: booking._id,
//         eventId: id,
//         eventTitle: event?.title || booking.eventTitle || 'Event',
//         attendeeEmail: booking.attendeeEmail,
//         quantity: Number(booking.quantity || 0),
//         amount: Number(booking.amount || 0),
//         bookingDate: booking.bookingDate,
//         transactionId: booking.transactionId || '',
//         paymentStatus: booking.paymentStatus,
//       };
//     });

//     res.send(result);
//   } catch (error) {
//     console.error('ORGANIZER BOOKINGS ERROR:', error);
//     res.status(500).send({
//       message: 'Failed to load organizer bookings',
//     });
//   }
// });


    app.post('/api/events', async (req, res) => {
      try {
        const data = req.body;
        const organizerEmail = data.organizerEmail || data.organizationEmail;

        if (!organizerEmail) {
          return res.status(400).send({
            message: 'Organizer email is required',
          });
        }

        const organizer = await usersCollection.findOne({
          email: organizerEmail,
        });

        if (!organizer) {
          return res.status(404).send({
            message: 'Organizer account not found',
          });
        }

        const organizerEventsCount = await eventsCollection.countDocuments({
          $or: [{ organizerEmail }, { organizationEmail: organizerEmail }],
        });

        if (!organizer.isPremium && organizerEventsCount >= 3) {
          return res.status(403).send({
            message: 'Your free limit is over',
            premiumRequired: true,
          });
        }

        const result = await eventsCollection.insertOne({
          ...data,
          ticketPrice: Number(data.ticketPrice),
          availableSeats: Number(data.availableSeats),
          organizerEmail,
          organizationEmail: organizerEmail,
          status: 'pending',
          createdAt: new Date(),
        });

        res.status(201).send({
          message: 'Event created successfully',
          insertedId: result.insertedId,
        });
      } catch (error) {
        console.error('CREATE EVENT ERROR:', error);
        res.status(500).send({ message: 'Failed to create event' });
      }
    });

    app.patch('/api/events/:id', async (req, res) => {
      try {
        const { id } = req.params;
        const {
          organizerEmail,
          title,
          banner,
          category,
          location,
          date,
          ticketPrice,
          availableSeats,
          description,
        } = req.body;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: 'Invalid event ID' });
        }

        if (!organizerEmail) {
          return res.status(400).send({
            message: 'Organizer email is required',
          });
        }

        const price = Number(ticketPrice);
        const seats = Number(availableSeats);

        if (
          !title?.trim() ||
          !banner?.trim() ||
          !category ||
          !location ||
          !date ||
          !description?.trim() ||
          !Number.isFinite(price) ||
          price < 0 ||
          !Number.isInteger(seats) ||
          seats < 1
        ) {
          return res.status(400).send({
            message: 'Please provide valid event information',
          });
        }

        const result = await eventsCollection.updateOne(
          {
            _id: new ObjectId(id),
            $or: [{ organizationEmail: organizerEmail }, { organizerEmail }],
          },
          {
            $set: {
              title: title.trim(),
              banner: banner.trim(),
              category,
              location,
              date,
              ticketPrice: price,
              availableSeats: seats,
              description: description.trim(),
              updatedAt: new Date(),
            },
          }
        );

        if (result.matchedCount === 0) {
          return res.status(404).send({
            message: 'Event not found or you do not own this event',
          });
        }

        res.send({
          message: 'Event updated successfully',
          modifiedCount: result.modifiedCount,
        });
      } catch (error) {
        console.error('UPDATE EVENT ERROR:', error);
        res.status(500).send({ message: 'Failed to update event' });
      }
    });

    app.delete('/api/events/:id', async (req, res) => {
      try {
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: 'Invalid event ID' });
        }

        const result = await eventsCollection.deleteOne({
          _id: new ObjectId(id),
        });

        res.send(result);
      } catch (error) {
        console.error('DELETE EVENT ERROR:', error);
        res.status(500).send({ message: 'Failed to delete event' });
      }
    });

    // ---------- PREMIUM CHECKOUT ----------
    app.post('/api/stripe/create-premium-checkout', async (req, res) => {
      try {
        if (!stripe) {
          return res.status(500).send({
            message: 'Stripe secret key is missing',
          });
        }

        const { organizerEmail } = req.body;

        if (!organizerEmail) {
          return res.status(400).send({
            message: 'Organizer email is required',
          });
        }

        const organizer = await usersCollection.findOne({
          email: organizerEmail,
        });

        if (!organizer) {
          return res.status(404).send({
            message: 'Organizer account not found',
          });
        }

        if (organizer.isPremium) {
          return res.status(400).send({
            message: 'Organizer is already Premium',
          });
        }

        const frontendUrl =
          process.env.FRONTEND_URL || 'http://localhost:3000';

        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          customer_email: organizerEmail,
          line_items: [
            {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: 'Ticketo Organizer Premium',
                  description: 'One-time payment for unlimited event creation',
                },
                unit_amount: 4900,
              },
              quantity: 1,
            },
          ],
          metadata: { purpose: 'organizer_premium', organizerEmail },
          success_url: `${frontendUrl}/dashboard/organizer/premium/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${frontendUrl}/dashboard/organizer/premium?canceled=true`,
        });

        res.status(200).send({ url: session.url });
      } catch (error) {
        console.error('CREATE CHECKOUT ERROR:', error);
        res.status(500).send({
          message: 'Could not create Stripe Checkout Session',
        });
      }
    });

    // ---------- PAYMENT HISTORY ----------
    app.get('/api/payment/:email', async (req, res) => {
      try {
        const result = await paymentCollection
          .find({ userEmail: req.params.email })
          .sort({ paidAt: -1 })
          .toArray();
        res.send(result);
      } catch (error) {
        console.error('GET PAYMENT HISTORY ERROR:', error);
        res.status(500).send({ message: 'Failed to load payments' });
      }
    });

    console.log('MongoDB and API routes are ready!');
  } catch (error) {
    console.error('MongoDB/API SETUP ERROR:', error);
    throw error;
  }
}

run().catch(console.dir);

app.get('/', (req, res) => {
  res.send('Ticketo Backend API is running!');
});

app.listen(port, () => {
  console.log(`Ticketo server listening on port ${port}`);
});
